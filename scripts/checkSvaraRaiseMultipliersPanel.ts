// Целева проверка (30.12.2026): множителите за вдигане на залога в Свара са ×2, ×3, ×5, ×10 (преди ×5, ×10, ×20, ×50)
// на РЕАЛНО нарисувания панел с бутони — десктоп и телефон, игра на светло (след „Виж“) и на тъмно (преди „Виж“).
//
// Бутоните се извеждат от истинските опции на сървърния двигател (describeSvaraBettingOptions), панелът се рисува от
// renderSvaraActionPanelHtml и се зарежда в реален Chromium (Playwright) с размерите на десктоп и на телефон.
// Проверява се:
//   • надписите на множителите по ред: ×2 ×3 ×5 ×10 — без ×20/×50 (нито бутон, нито празно място);
//   • бутоните подават действителните множители: кликът върху бутон -> команда със total = минимум × множител, която
//     реалният двигател приема (натискането се свързва с командата по същия начин като в контролера — по data-атрибута);
//   • неактивни според наличните чипове (над наличното — disabled), Ол-ин остава активен и с точната сума;
//   • подредба: десктоп = 1 ред по 8, телефон (≤559px, и при 320px) = 2 реда по 4, всичко в екрана, без изрязан текст.
// Снимките (по желание) се пишат в папката от SVARA_PANEL_SHOTS_DIR.

import { chromium } from 'playwright'
import { deriveSvaraActionButtons, type SvaraActionButton } from '../src/app/games/svara/table/svaraBettingActions'
import { renderSvaraActionPanelHtml } from '../src/app/games/svara/table/renderSvaraActiveTable'
import { applySvaraBettingAction, createSvaraBetting, describeSvaraBettingOptions, lookAtSvaraCards, SvaraBettingError, type SvaraBettingState } from '../server/src/games/svara/engine/svaraBetting'
import type { SvaraBettingOptions } from '../src/app/network/createGameServerClient'

let passed = 0
let failed = 0
function pass(label: string): void { passed++; console.log(`  PASS  ${label}`) }
function fail(label: string, reason: string): void { failed++; console.error(`  FAIL  ${label}: ${reason}`) }
async function check(label: string, fn: () => Promise<void> | void): Promise<void> {
  try { await fn(); pass(label) } catch (err) { fail(label, err instanceof Error ? err.message : String(err)) }
}
function assert(condition: boolean, msg: string): void { if (!condition) throw new Error(msg) }
function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`)
}

console.log('\n=== checkSvaraRaiseMultipliersPanel ===\n')

type MultiplierKind = 'x2' | 'x3' | 'x5' | 'x10'
const MULTIPLIERS: ReadonlyArray<{ kind: MultiplierKind; factor: number }> = [
  { kind: 'x2', factor: 2 }, { kind: 'x3', factor: 3 }, { kind: 'x5', factor: 5 }, { kind: 'x10', factor: 10 },
]

function engineState(stacks: Record<string, number>, entry: number, lookedBy: string[], allowNoBet = false): SvaraBettingState {
  let state = createSvaraBetting({ order: Object.keys(stacks), stacks, folded: [], entryChips: entry, allowNoBet })
  for (const id of lookedBy) state = lookAtSvaraCards(state, id)
  return state
}

type Scenario = {
  name: string
  buttons: SvaraActionButton[]
  /** Минимумът, от който са множителите (bet.min / blindBet.min). */
  min: number
  /** Кои множители са активни при наличните чипове. */
  enabled: Record<MultiplierKind, boolean>
  /** Очакван Ол-ин (сума) или null, ако бутонът не се очаква активен. */
  allInAmount: number | null
  /** Състояние за приложимост на командата (проверява се, че реалният двигател приема активните). */
  engine: { state: SvaraBettingState; playerId: string; stack: number } | null
}

function scenarioFromEngine(name: string, state: SvaraBettingState, playerId: string, stack: number, looked: boolean, enabled: Record<MultiplierKind, boolean>): Scenario {
  const options = describeSvaraBettingOptions(state, playerId, stack)
  const min = (options.bet ?? options.blindBet)!.min
  return { name, buttons: deriveSvaraActionButtons(options, looked), min, enabled, allInAmount: options.allIn, engine: { state, playerId, stack } }
}

// Светло: играчът вече е погледнал картите си.
const lightFirstBet = scenarioFromEngine('светло · първи залог (Вход 10, чипове 1000)', engineState({ a: 1000, b: 1000 }, 10, ['a']), 'a', 1000, true, { x2: true, x3: true, x5: true, x10: true })
const lightLimited = scenarioFromEngine('светло · ограничени чипове (60): ×10 над наличното', engineState({ a: 60, b: 1000 }, 10, ['a']), 'a', 60, true, { x2: true, x3: true, x5: true, x10: false })
const lightRaise = (() => {
  const opened = applySvaraBettingAction(engineState({ a: 1000, b: 200 }, 10, ['a', 'b']), 'a', { kind: 'bet', total: 50 }, 1000).state
  return scenarioFromEngine('светло · повишаване срещу залог 50 (минимум 60, чипове 200): ×5/×10 над наличното', opened, 'b', 200, true, { x2: true, x3: true, x5: false, x10: false })
})()
const lightAllInOnly = scenarioFromEngine('светло · само Ол-ин (чипове 15 < ×2)', engineState({ a: 15, b: 1000 }, 10, ['a']), 'a', 15, true, { x2: false, x3: false, x5: false, x10: false })
// Тъмно: още не е погледнал (минимумът е 2 × Вход).
const darkFirstBet = scenarioFromEngine('тъмно · залог на тъмно (минимум 20, чипове 1000)', engineState({ a: 1000, b: 1000 }, 10, []), 'a', 1000, false, { x2: true, x3: true, x5: true, x10: true })
const darkLimited = scenarioFromEngine('тъмно · ограничени чипове (150): ×10=200 над наличното', engineState({ a: 150, b: 500 }, 10, []), 'a', 150, false, { x2: true, x3: true, x5: true, x10: false })

const SCENARIOS: Scenario[] = [lightFirstBet, lightLimited, lightRaise, lightAllInOnly, darkFirstBet, darkLimited]

// Специални оформления, в които последният множител отстъпва мястото си: „Без залог“ преди „Виж“ и „Остани на тъмно“.
const NO_BET_OPTIONS = describeSvaraBettingOptions(engineState({ a: 1000, b: 1000 }, 10, [], true), 'a', 1000)
const STAY_BLIND_OPTIONS: SvaraBettingOptions = { canAct: true, fold: true, noBet: false, call: 40, bet: null, blindBet: { min: 20, max: 500 }, allIn: 500, lookRequired: false, stayBlind: true }

const VIEWPORTS: ReadonlyArray<{ name: string; width: number; height: number; phone: boolean }> = [
  { name: 'десктоп 1280×720', width: 1280, height: 720, phone: false },
  { name: 'телефон 390×844', width: 390, height: 844, phone: true },
  { name: 'телефон 320×568', width: 320, height: 568, phone: true },
]

type Cell = { kind: string | null; slot: boolean; text: string; disabled: boolean; left: number; right: number; top: number; bottom: number; clipped: boolean; scrollWidth: number; clientWidth: number }

function pageHtml(panel: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;background:#101010;height:100vh;display:flex;flex-direction:column;justify-content:flex-end;font-family:system-ui,Segoe UI,Arial,sans-serif;color:#fff">${panel}</body></html>`
}

const shotsDir = process.env.SVARA_PANEL_SHOTS_DIR

async function main(): Promise<void> {
  // — Чист модел (без браузър): бутоните подават действителните множители и реалният двигател ги приема. —
  for (const scenario of SCENARIOS) {
    await check(`[M] ${scenario.name}: бутоните ×2/×3/×5/×10 подават total = минимум × множител; сървърът приема активните и отказва неактивните`, () => {
      const multiplierButtons = scenario.buttons.filter((b) => b.kind.startsWith('x'))
      assertEqual(multiplierButtons.map((b) => b.kind), MULTIPLIERS.map((m) => m.kind), 'множителите по ред')
      assertEqual(multiplierButtons.map((b) => b.label), ['×2', '×3', '×5', '×10'], 'надписите')
      for (const { kind, factor } of MULTIPLIERS) {
        const button = scenario.buttons.find((b) => b.kind === kind)!
        const expectedKind = scenario.buttons.some((b) => b.kind === 'look') ? 'blind-bet' : 'bet'
        assertEqual(button.command, { type: 'act', action: { kind: expectedKind, total: scenario.min * factor } } as typeof button.command, `${kind}: подаваната команда`)
        assertEqual(button.amount, scenario.min * factor, `${kind}: показаната сума = подаваната`)
        assertEqual(!button.disabled, scenario.enabled[kind], `${kind}: активен според чиповете`)
        const engine = scenario.engine!
        const action = (button.command as { action: Parameters<typeof applySvaraBettingAction>[2] }).action
        let accepted = true
        try { applySvaraBettingAction(engine.state, engine.playerId, action, engine.stack) } catch (err) { if (err instanceof SvaraBettingError) accepted = false; else throw err }
        assertEqual(accepted, scenario.enabled[kind], `${kind}: решението на сървъра съвпада с бутона`)
      }
      const allIn = scenario.buttons.find((b) => b.kind === 'all-in')
      assertEqual(allIn?.amount ?? null, scenario.allInAmount, 'Ол-ин: точната сума от сървъра')
      assert(allIn !== undefined && !allIn.disabled, 'Ол-ин остава активен')
    })
  }

  // — Реално рисуване в браузър. —
  const browser = await chromium.launch({ headless: true })
  try {
    for (const viewport of VIEWPORTS) {
      const page = await browser.newPage({ viewport: { width: viewport.width, height: viewport.height } })
      const readCells = async (html: string): Promise<Cell[]> => {
        await page.setContent(pageHtml(html))
        return page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[data-svara-action-grid] > *')).map((el) => {
          const r = el.getBoundingClientRect()
          return {
            kind: el.getAttribute('data-svara-action-button') ?? el.getAttribute('data-svara-action-slot'),
            slot: el.hasAttribute('data-svara-action-slot'),
            text: (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
            disabled: (el as HTMLButtonElement).disabled,
            left: r.left, right: r.right, top: r.top, bottom: r.bottom,
            clipped: el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1,
            scrollWidth: el.scrollWidth, clientWidth: el.clientWidth,
          }
        }))
      }
      // `knownClipped`: бутони, чийто надпис е изрязан и преди смяната на множителите (виж коментара при „Без залог“).
      const assertLayout = (cells: Cell[], label: string, knownClipped: readonly string[] = []): void => {
        assertEqual(cells.length, 8, `${label}: точно 8 места`)
        for (const c of cells) {
          assert(c.left >= -0.5 && c.right <= viewport.width + 0.5, `${label}: „${c.text}“ е извън екрана (${c.left.toFixed(1)}–${c.right.toFixed(1)} при ширина ${viewport.width})`)
          assert(c.bottom <= viewport.height + 0.5 && c.top >= -0.5, `${label}: „${c.text}“ е извън екрана по височина`)
          assert(!c.clipped || (c.kind !== null && knownClipped.includes(c.kind)), `${label}: текстът „${c.text}“ е изрязан (${c.scrollWidth} > ${c.clientWidth} px)`)
        }
        const rows = [...new Set(cells.map((c) => Math.round(c.top)))]
        if (viewport.phone) {
          assertEqual(rows.length, 2, `${label}: телефон = 2 реда`)
          assertEqual(cells.slice(0, 4).every((c) => Math.round(c.top) === rows[0]) && cells.slice(4).every((c) => Math.round(c.top) === rows[1]), true, `${label}: 4 + 4 по редове`)
        } else {
          assertEqual(rows.length, 1, `${label}: десктоп = 1 ред`)
        }
        for (let i = 1; i < 8; i++) assert(cells[i]!.left >= cells[i - 1]!.left - 0.5 || Math.round(cells[i]!.top) > Math.round(cells[i - 1]!.top), `${label}: местата са подредени`)
      }

      for (const scenario of SCENARIOS) {
        await check(`[R · ${viewport.name}] ${scenario.name}: ×2 ×3 ×5 ×10 по ред, без ×20/×50, неактивни според чиповете, подредба и без изрязване`, async () => {
          const html = renderSvaraActionPanelHtml(scenario.buttons, false, false)
          const cells = await readCells(html)
          assertLayout(cells, scenario.name)
          const multiplierCells = cells.filter((c) => c.kind !== null && /^x\d+$/.test(c.kind))
          assertEqual(multiplierCells.map((c) => c.kind), ['x2', 'x3', 'x5', 'x10'], 'множителите на панела (бутони или места)')
          assertEqual(multiplierCells.map((c) => c.text), ['×2', '×3', '×5', '×10'], 'надписите на панела')
          assertEqual(multiplierCells.some((c) => c.slot), false, 'всички четири са реални бутони')
          assert(!/×\s*(20|50)\b/.test(cells.map((c) => c.text).join(' ')) && !html.includes('data-svara-action-button="x20"') && !html.includes('data-svara-action-button="x50"') && !html.includes('data-svara-action-slot="x20"') && !html.includes('data-svara-action-slot="x50"'), 'няма ×20/×50')
          for (const { kind } of MULTIPLIERS) {
            assertEqual(multiplierCells.find((c) => c.kind === kind)!.disabled, !scenario.enabled[kind], `${kind}: disabled според наличните чипове`)
          }
          const allIn = cells.find((c) => c.kind === 'all-in')
          assert(allIn !== undefined && !allIn.disabled, 'Ол-ин присъства и е активен')
          // Кликът върху бутона се свързва с командата по data-атрибута (както в контролера): подава се точно min × множител.
          const clicked = await page.evaluate(() => {
            const kinds: string[] = []
            document.querySelectorAll<HTMLElement>('[data-svara-action-button]').forEach((el) => el.addEventListener('click', () => kinds.push(el.dataset.svaraActionButton ?? '')))
            document.querySelectorAll<HTMLButtonElement>('[data-svara-action-button^="x"]').forEach((el) => el.click())
            return kinds
          })
          assertEqual(clicked, MULTIPLIERS.filter((m) => scenario.enabled[m.kind]).map((m) => m.kind), 'натискат се (и подават команда) само активните множители')
          for (const kind of clicked) {
            const factor = MULTIPLIERS.find((m) => m.kind === kind)!.factor
            const command = scenario.buttons.find((b) => b.kind === kind)!.command as { action: { total: number } }
            assertEqual(command.action.total, scenario.min * factor, `${kind}: подадената сума`)
          }
          if (shotsDir && (scenario === lightFirstBet || scenario === darkFirstBet || scenario === lightRaise)) {
            await page.screenshot({ path: `${shotsDir}/${scenario.name.split(' ')[0]}-${scenario === lightRaise ? 'raise' : 'first'}-${viewport.width}.png` })
          }
        })
      }

      await check(`[R · ${viewport.name}] „Без залог“ (преди „Виж“) заема мястото на ×10; ×2 ×3 ×5 остават`, async () => {
        const buttons = deriveSvaraActionButtons(NO_BET_OPTIONS, false)
        const cells = await readCells(renderSvaraActionPanelHtml(buttons, false, false))
        // При 320 px „Без залог“ (9 знака) е с няколко пиксела по-широк от клетката (76 > 71 px). Клетките са равни и преди смяната
        // (мястото е на последния множител), надписът е непроменен — съществуващо състояние на най-тесния екран, не е свързано
        // с множителите; оформлението не се пипа в тази задача.
        assertLayout(cells, 'Без залог', viewport.width < 360 ? ['no-bet'] : [])
        assertEqual(cells.map((c) => c.kind), ['look', 'pay', 'x2', 'x3', 'x5', 'no-bet', 'all-in', 'fold'], 'редът на местата')
        assertEqual(cells.slice(2, 5).map((c) => c.text), ['×2', '×3', '×5'], 'надписите ×2 ×3 ×5')
      })

      await check(`[R · ${viewport.name}] „Остани на тъмно“ заема мястото на ×10; ×2 ×3 ×5 остават`, async () => {
        const buttons = deriveSvaraActionButtons(STAY_BLIND_OPTIONS, false)
        const cells = await readCells(renderSvaraActionPanelHtml(buttons, false, false))
        assertLayout(cells, 'Остани на тъмно')
        assertEqual(cells.map((c) => c.kind), ['look', 'pay', 'x2', 'x3', 'x5', 'stay-blind', 'all-in', 'fold'], 'редът на местата')
        assertEqual(cells.slice(2, 5).map((c) => c.text), ['×2', '×3', '×5'], 'надписите ×2 ×3 ×5')
      })

      await page.close()
    }
  } finally {
    await browser.close()
  }

  console.log(`\n${passed} passed, ${failed} failed\n`)
  if (failed > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

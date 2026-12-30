/**
 * checkSvaraBetSizes.ts — допустимите размери на залог/повишаване в Свара (единният източник svaraBetSizes.ts).
 *
 *  [1] Стълбата: min (само без „Плати“), ×2, ×3, ×5, ×10 (от 30.12.2026; преди ×5, ×10, ×20, ×50); над стека — недостъпни. Бутоните подават ДЕЙСТВИТЕЛНИТЕ суми на новите множители (не само надписи).
 *  [2] Сървърният (строгият) режим отхвърля нестандартни нови залози (69, 749 при Вход 50) с bet-size-not-allowed;
 *      допустимите и „целият остатък“ (= Ол-ин) минават; чистият двигател без строг режим е непроменен.
 *  [3] Трите стратегии на заместващия бот избират САМО допустими суми в строгия режим (некръгли стекове, 2 и 3
 *      играчи, всички сили на ръката), без нито един отказ, а общият брой чипове се пази.
 *  [4] Плащане и ол-ин при некръгла наличност/залог (като във възстановен мач): не се закръгляват, чиповете се пазят.
 *
 * Пускане (от server/): npx tsx scripts/checkSvaraBetSizes.ts
 */

import {
  applySvaraBettingAction,
  createSvaraBetting,
  describeSvaraBettingOptions,
  lookAtSvaraCards,
  type SvaraBettingAction,
  type SvaraBettingState,
} from '../src/games/svara/engine/svaraBetting.js'
import { SVARA_BET_MULTIPLIERS, svaraAffordableBetTotals, svaraBetSizeLadder } from '../src/games/svara/engine/svaraBetSizes.js'
import { SVARA_BOT_STRATEGIES } from '../src/games/svara/engine/svaraMatch.js'
import { decideSvaraBot } from '../src/games/svara/bots/svaraBotStrategies.js'
import type { SvaraBotView } from '../src/games/svara/bots/svaraBotView.js'
import { deriveSvaraActionButtons, SVARA_MULTIPLIERS } from '../../src/app/games/svara/table/svaraBettingActions.js'

let passed = 0
let failed = 0
function check(name: string, condition: boolean, detail = ''): void {
  if (condition) { passed++; console.log(`  PASS  ${name}`) } else { failed++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`) }
}
function code(fn: () => unknown): string | null {
  try { fn(); return null } catch (error) { return (error as { code?: string }).code ?? String(error) }
}

const ENTRY = 50
const strict = { strictBetSizes: true }
const fresh = (order: string[], stacks: Record<string, number>): SvaraBettingState => createSvaraBetting({ order, stacks, folded: [], entryChips: ENTRY, allowNoBet: false })
const bet = (state: SvaraBettingState, id: string, total: number, stack: number, rules = strict) => applySvaraBettingAction(lookAtSvaraCards(state, id), id, { kind: 'bet', total }, stack, rules)

console.log('\n[1] Стълбата на допустимите суми')
{
  const open = svaraBetSizeLadder({ call: null, bet: { min: 50, max: 5000 }, blindBet: null })!
  check('множителите са точно ×2, ×3, ×5, ×10 (единният източник), клиентските бутони — от него', JSON.stringify(SVARA_BET_MULTIPLIERS) === '[2,3,5,10]' && JSON.stringify(SVARA_MULTIPLIERS.map((m) => [m.kind, m.factor])) === '[["x2",2],["x3",3],["x5",5],["x10",10]]')
  check('без „Плати“: 50, 100, 150, 250, 500', JSON.stringify(svaraAffordableBetTotals(open)) === '[50,100,150,250,500]', JSON.stringify(svaraAffordableBetTotals(open)))
  const facing = svaraBetSizeLadder({ call: 120, bet: { min: 170, max: 1000 }, blindBet: null })!
  check('с „Плати“: без ×1; ×2 (340), ×3 (510), ×5 (850) са в стека, ×10 (1700) не е', JSON.stringify(svaraAffordableBetTotals(facing)) === '[340,510,850]', JSON.stringify(svaraAffordableBetTotals(facing)))
  const blind = svaraBetSizeLadder({ call: null, bet: null, blindBet: { min: 100, max: 3000 } })!
  check('на тъмно: blind-bet с min ×1/2/3/5/10', blind.kind === 'blind-bet' && JSON.stringify(svaraAffordableBetTotals(blind)) === '[100,200,300,500,1000]', JSON.stringify(svaraAffordableBetTotals(blind)))
  check('няма залог → няма стълба', svaraBetSizeLadder({ call: null, bet: null, blindBet: null }) === null)
  // Клиентските бутони са от същата стълба.
  const options = { canAct: true, fold: true, noBet: false, call: null, bet: { min: 50, max: 300 }, blindBet: null, allIn: 300, lookRequired: false, stayBlind: false }
  const buttons = deriveSvaraActionButtons(options as never, true, ENTRY)
  const multiplierButtons = buttons.filter((b) => /^x\d+$/.test(b.kind))
  check('бутоните за повишаване: точно ×2, ×3, ×5, ×10 по ред (без ×20/×50)', JSON.stringify(multiplierButtons.map((b) => [b.kind, b.label])) === '[["x2","×2"],["x3","×3"],["x5","×5"],["x10","×10"]]', JSON.stringify(multiplierButtons.map((b) => b.kind)))
  check('бутоните: Заложи 50; ×2 (100), ×3 (150), ×5 (250) активни; ×10 (500, над стека 300) неактивен', buttons.find((b) => b.kind === 'pay')?.amount === 50
    && buttons.find((b) => b.kind === 'x2')?.amount === 100 && buttons.find((b) => b.kind === 'x3')?.amount === 150 && buttons.find((b) => b.kind === 'x5')?.amount === 250
    && ['x2', 'x3', 'x5'].every((kind) => !buttons.find((b) => b.kind === kind)!.disabled) && buttons.find((b) => b.kind === 'x10')?.amount === 500 && buttons.find((b) => b.kind === 'x10')!.disabled)
  // Бутонът ПОДАВА действителната сума на новия множител (а не само нов надпис): командата носи total = min × множител.
  check('командите на бутоните носят действителните суми: x2 → bet 100, x3 → bet 150, x5 → bet 250, x10 → bet 500', multiplierButtons.every((b) => JSON.stringify(b.command) === JSON.stringify({ type: 'act', action: { kind: 'bet', total: 50 * Number(b.kind.slice(1)) } })))
  check('Ол-ин остава: сумата е реалната цел от сървъра (300)', buttons.find((b) => b.kind === 'all-in')?.amount === 300)
}

console.log('\n[2] Сървърът (строг режим) отхвърля нестандартните нови залози')
{
  const stacks = { a: 5000, b: 5000 }
  const s0 = fresh(['a', 'b'], stacks)
  check('69 е отказан (bet-size-not-allowed)', code(() => bet(s0, 'a', 69, 5000)) === 'bet-size-not-allowed')
  check('749 е отказан (bet-size-not-allowed)', code(() => bet(s0, 'a', 749, 5000)) === 'bet-size-not-allowed')
  check('50, 100 (×2), 150 (×3), 250 (×5), 500 (×10) са приети', [50, 100, 150, 250, 500].every((t) => code(() => bet(s0, 'a', t, 5000)) === null))
  check('старите ×20 (1000) и ×50 (2500), както и ×4 (200), вече са отказани (bet-size-not-allowed)', [1000, 2500, 200].every((t) => code(() => bet(s0, 'a', t, 5000)) === 'bet-size-not-allowed'))
  check('без строг режим двигателят е непроменен (69 е приет)', code(() => bet(s0, 'a', 69, 5000, {})) === null)
  check('целият остатък като залог (= Ол-ин) е приет', code(() => bet(s0, 'a', 5000, 5000)) === null)
  const blindState = fresh(['a', 'b'], stacks)
  const blindTry = (total: number) => code(() => applySvaraBettingAction(blindState, 'a', { kind: 'blind-bet', total }, 5000, strict))
  check('тъмен залог 150 (между min 100 и ×2) е отказан; 100, 200 (×2), 300 (×3), 500 (×5), 1000 (×10) са приети; 2000 (старото ×20) е отказан', blindTry(150) === 'bet-size-not-allowed'
    && [100, 200, 300, 500, 1000].every((t) => blindTry(t) === null) && blindTry(2000) === 'bet-size-not-allowed', JSON.stringify([150, 100, 200, 300, 500, 1000, 2000].map(blindTry)))
  // Повишаване срещу залог: при „Плати“ няма ×1 (както в бутоните).
  const afterBet = bet(s0, 'a', 250, 5000).state
  check('срещу залог 250: повишаване 300 (min ×1) и 450 (×1,5) са отказани; 600 (×2), 900 (×3), 1500 (×5), 3000 (×10) са приети', [300, 450].every((t) => code(() => bet(afterBet, 'b', t, 5000)) === 'bet-size-not-allowed') && [600, 900, 1500, 3000].every((t) => code(() => bet(afterBet, 'b', t, 5000)) === null))
}

console.log('\n[3] Трите стратегии на бота: само допустими суми, чиповете се пазят (строг режим)')
{
  const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
  for (const strategy of SVARA_BOT_STRATEGIES) {
    let hands = 0, bets = 0, blindBets = 0, rejected = 0, conserved = true
    const sizes = new Map<number, number>()
    for (let seed = 1; seed <= 400; seed++) {
      const random = rng(seed)
      const order = seed % 2 ? ['p1', 'p2'] : ['p1', 'p2', 'p3']
      // Некръгли стекове — като във възстановен мач.
      const stacks: Record<string, number> = Object.fromEntries(order.map((id, i) => [id, [1301, 8599, 4097][i]! + Math.floor(random() * 7)]))
      const total = Object.values(stacks).reduce((a, b) => a + b, 0)
      let state = fresh(order, { ...stacks })
      const points = Object.fromEntries(order.map((id) => [id, 12 + Math.floor(random() * 21)]))
      let guard = 0
      while (!state.complete && guard++ < 60) {
        const id = state.toAct!
        const left = stacks[id]!
        const opts = describeSvaraBettingOptions(state, id, left)
        const looked = state.looked.includes(id)
        const view: SvaraBotView = { roundKind: 'ordinary', ownCards: null, ownPoints: looked ? points[id]! : null, ownLooked: looked, stack: left,
          opponentsInHand: order.filter((o) => o !== id && !state.folded.includes(o)).length, opponentStacks: [], joinFee: null, lockedPotTotal: 0, carriedTotal: 0 }
        const decision = decideSvaraBot({ matchId: 'm', kind: 'turn', playerId: id, roundId: `r${seed}`, actionVersion: state.log.length, botMoves: 0, revision: guard,
          strategy, seed: `seed-${seed}`, looked, canLook: !looked, options: opts, view })
        if (decision.kind === 'look') { state = lookAtSvaraCards(state, id); continue }
        if (decision.kind !== 'act') { rejected++; break }
        const action: SvaraBettingAction = decision.action
        try {
          const result = applySvaraBettingAction(state, id, action, left, strict)
          state = result.state
          stacks[id] = left - result.added
          if (action.kind === 'bet') { bets++; sizes.set(action.total, (sizes.get(action.total) ?? 0) + 1) }
          if (action.kind === 'blind-bet') blindBets++
        } catch { rejected++; break }
      }
      hands++
      const inPot = Object.values(state.voluntary).reduce((a, b) => a + b, 0)
      if (Object.values(stacks).reduce((a, b) => a + b, 0) + inPot !== total) conserved = false
    }
    check(`${strategy}: ${hands} раздавания, ${bets} залога, ${blindBets} тъмни — нито един отказ от сървъра`, rejected === 0 && bets > 0, `rejected=${rejected} bets=${bets}`)
    check(`${strategy}: чиповете се пазят (стекове + залози = начален брой)`, conserved, `размери=${[...sizes.keys()].sort((a, b) => a - b).slice(0, 12).join(',')}`)
  }
}

console.log('\n[4] Плащане и ол-ин с некръгла наличност/залог (като във възстановен мач)')
{
  // „Възстановено“ състояние: некръгъл залог 69, получен по старото правило (без строг режим).
  const stacks = { a: 1301, b: 8599 }
  const s0 = fresh(['a', 'b'], stacks)
  const restored = bet(s0, 'a', 69, 1301, {})
  stacks.a -= restored.added
  const opts = describeSvaraBettingOptions(restored.state, 'b', stacks.b)
  check('опциите на b срещу некръглия залог: плащане 69 е налично', opts.call === 69)
  const pay = applySvaraBettingAction(lookAtSvaraCards(restored.state, 'b'), 'b', { kind: 'call' }, stacks.b, strict)
  check('плащането на 69 в строг режим удържа точно 69 (без закръгляване)', pay.added === 69 && pay.state.complete)
  // Ол-ин за целия некръгъл стек срещу по-голям залог.
  const big = bet(fresh(['a', 'b'], { a: 8599, b: 1301 }), 'a', 500, 8599).state
  const allIn = applySvaraBettingAction(lookAtSvaraCards(big, 'b'), 'b', { kind: 'all-in' }, 1301, strict)
  check('ол-ин с некръглия стек 1301 удържа точно 1301 и затваря наддаването', allIn.added === 1301 && allIn.state.voluntary.b === 1301)
  // Недостатъчна наличност за плащане: само ол-ин (за плащане), не се иска закръгляване.
  // Най-големият нов залог по стълбата е ×10 (500) — по-голям от стека на b (1301) се получава само с целия остатък на a (= Ол-ин, 8599).
  const huge = bet(fresh(['a', 'b'], { a: 8599, b: 1301 }), 'a', 8599, 8599).state
  const short = applySvaraBettingAction(lookAtSvaraCards(huge, 'b'), 'b', { kind: 'all-in' }, 1301, strict)
  check('непълно плащане с ол-ин при недостатъчна наличност е прието', short.added === 1301)
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

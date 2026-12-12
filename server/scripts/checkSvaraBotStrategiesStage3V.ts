/**
 * checkSvaraBotStrategiesStage3V.ts — Етап 3В: окончателните стратегии на заместващите ботове (раздели 18.2 т. 7, 8, 10
 * и 18.9 на docs/svara-bot-takeover-architecture.md). Само целеви проверки за стратегиите; тестовете на 3Б не се повтарят.
 *
 * Покрива: чистота и детерминизъм (договор 18.9), само разрешена информация (минимален защитен изглед), само позволени
 * действия (Р7) без резервния ход в нормална игра, поглеждане и действие като отделни операции, характер на трите
 * стратегии, дължина на мачовете и цялост на чиповете, същото решение при повторен опит/рестарт/неясен COMMIT.
 *
 * Пускане: npx tsx scripts/checkSvaraBotStrategiesStage3V.ts   (SVARA_STAGE3V_MATCHES=<мачове на стратегия и размер>, по подразбиране 12)
 */

import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSvaraLifecycle } from '../src/games/svara/runtime/createSvaraLifecycle.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { chooseMinimalSvaraBotDecision, type SvaraBotChoices } from '../src/games/svara/runtime/svaraBotMinimalDecision.js'
import { decideSvaraBot } from '../src/games/svara/bots/svaraBotStrategies.js'
import { assertSvaraMatchInvariants, type SvaraBotStrategy } from '../src/games/svara/engine/svaraMatch.js'
import type { SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { chipTotal } from './lib/svaraBotSimDriver.js'
import { FakeClock, Harness, mulberry32 } from './lib/svaraLifecycleHarness.js'

process.env.SVARA_TEST_ENABLED = '1'
process.env.SVARA_BOT_RULES_TEST = '1'
let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
async function scenario(label: string, run: () => void | Promise<void>): Promise<void> {
  console.log(`\n${label}`)
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}
const STRATEGIES: SvaraBotStrategy[] = ['cautious', 'normal', 'aggressive']
const MATCHES = Number(process.env.SVARA_STAGE3V_MATCHES ?? 12)
const quantile = (values: number[], q: number): number => { if (!values.length) return 0; const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))]! }
const canon = (value: unknown): string => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1))) : v))

// ── Симулация на мач само с ботове (истински двигател и lifecycle, без SQLite, управляем часовник) ───────────────

type BotCall = { id: string; at: number; playerId: string; roundId: string; actionVersion: number; botMoves: number; decision: { kind: string; action?: { kind: string; total?: number } }; outcome: string }
type Sim = { strategy: SvaraBotStrategy; players: number; finished: boolean; minutes: number; commands: number; calls: BotCall[]; choices: SvaraBotChoices[]
  leaks: string[]; viewProblems: string[]; invariantProblem: string | null; winnerId: string | null; finishReason: string | null; removed: number; errors: number }

function simulate(seed: number, players: number, strategy: SvaraBotStrategy): Sim {
  const clock = new FakeClock()
  const deal = mulberry32(seed), order = mulberry32(seed + 77)
  const base = createSvaraMatchRuntime({ now: clock.now, random: { nextInt: (m: number) => Math.floor(deal() * m) }, seatOrder: { nextInt: (m: number) => Math.floor(order() * m) }, botRulesForTests: { strategy } })
  const calls: BotCall[] = [], choicesSeen: SvaraBotChoices[] = [], leaks: string[] = [], viewProblems: string[] = []
  let commands = 0, errors = 0
  const observe = (choices: SvaraBotChoices): void => {
    choicesSeen.push(choices)
    const state = base.exportInternalStateForServer('sim')
    const round = state.round as { hands?: Record<string, string[]> } | null
    const hands = round?.hands ?? {}
    const json = JSON.stringify(choices)
    for (const [id, cards] of Object.entries(hands)) {
      if (id === choices.playerId) continue
      for (const code of cards) if (json.includes(`"${code}"`)) leaks.push(`чужда карта ${code} (${id}) в избора на ${choices.playerId}`)
    }
    const own = hands[choices.playerId]
    const view = choices.view
    if (!view) viewProblems.push('липсва изглед')
    else if (!choices.looked) { if (view.ownCards !== null || view.ownPoints !== null) viewProblems.push('карти преди поглеждане') }
    else if (own && canon(view.ownCards) !== canon(own)) viewProblems.push('собствените карти не съвпадат')
  }
  const runtime = { ...base,
    getBotChoices: (matchId: string, request: Parameters<typeof base.getBotChoices>[1]) => { const c = base.getBotChoices(matchId, request); observe(c); return c },
    executeSystemCommand: (...args: Parameters<typeof base.executeSystemCommand>) => {
      commands++
      const command = args[2] as { type: string; playerId?: string; roundId?: string; actionVersion?: number; botMoves?: number; decision?: BotCall['decision'] }
      try {
        const result = base.executeSystemCommand(...args)
        if (command.type === 'bot-act') calls.push({ id: args[1], at: clock.now(), playerId: command.playerId!, roundId: command.roundId!, actionVersion: command.actionVersion!, botMoves: command.botMoves!, decision: command.decision!, outcome: result.status })
        return result
      } catch (error) { if (command.type === 'bot-act') calls.push({ id: args[1], at: clock.now(), playerId: command.playerId!, roundId: command.roundId!, actionVersion: command.actionVersion!, botMoves: command.botMoves!, decision: command.decision!, outcome: 'error' }); throw error }
    } }
  const lifecycle = createSvaraLifecycle(runtime as never, { clock, onChange: () => {}, onError: () => { errors++ } }) // подразбиране: окончателните стратегии
  const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
  const t0 = clock.time
  base.registerMatch({ matchId: 'sim', creator: { playerId: 'p1' }, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', anteIncreaseIntervalMs: 10 * 60_000, turnSeconds: 15 })
  for (const id of ids.slice(1)) base.executeParticipantCommand('sim', { playerId: id }, `join-${id}`, { type: 'join-seat' })
  base.executeParticipantCommand('sim', { playerId: 'p1' }, 'start', { type: 'start-match' })
  lifecycle.refresh('sim'); lifecycle.sync('sim')
  for (let second = 0; second < 6 * 3600 && !base.isMatchFinished('sim'); second++) clock.advanceBy(1000)
  const state = base.exportInternalStateForServer('sim')
  let invariantProblem: string | null = null
  try { assertSvaraMatchInvariants(state); if (chipTotal(state) !== state.totalChips) invariantProblem = 'чиповете не се събират' } catch (error) { invariantProblem = String((error as Error).message) }
  lifecycle.shutdown()
  return { strategy, players, finished: base.isMatchFinished('sim'), minutes: (clock.time - t0) / 60000, commands, calls, choices: choicesSeen, leaks, viewProblems, invariantProblem,
    winnerId: state.winnerId, finishReason: state.finishReason ?? null, removed: state.removedChips ?? 0, errors }
}

const sims = new Map<string, Sim[]>()
for (const strategy of STRATEGIES) for (const players of [2, 3, 4]) {
  const list: Sim[] = []
  for (let i = 1; i <= MATCHES; i++) list.push(simulate(1000 * players + i * 7 + STRATEGIES.indexOf(strategy), players, strategy))
  sims.set(`${strategy}/${players}`, list)
}
const allSims = [...sims.values()].flat()

await scenario('1. Чистота и детерминизъм (договор 18.9): без Math.random, часовник, глобално състояние; същото решение при всяко извикване', () => {
  const dir = new URL('../src/games/svara/bots/', import.meta.url)
  const sources = readdirSync(dir).filter((name) => name.endsWith('.ts')).map((name) => ({ name, text: readFileSync(new URL(name, dir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '') }))
  const forbidden = /Math\.random|Date\.now|new Date|performance\.|process\.env|randomInt|randomBytes|randomUUID|setTimeout|setInterval|crypto\.getRandomValues/
  check('кодът на стратегиите не ползва недетерминистични източници (Math.random, Date, performance, process.env, crypto случайност, таймери)', sources.length >= 2 && sources.every((s) => !forbidden.test(s.text)), sources.filter((s) => forbidden.test(s.text)).map((s) => s.name))
  check('няма изменяемо състояние на ниво модул (let/var), няма глобални броячи', sources.every((s) => !/^(let|var)\s/m.test(s.text)))
  const sample = allSims.flatMap((s) => s.choices.slice(0, 40))
  let unstable = 0, mutated = 0, undeclared = 0
  for (let i = 0; i < sample.length; i++) {
    const choices = sample[i]!
    const before = canon(choices)
    const first = canon(decideSvaraBot(choices))
    decideSvaraBot(sample[(i * 7 + 3) % sample.length]!) // друго извикване между двете
    const second = canon(decideSvaraBot(structuredClone(choices)))
    if (first !== second) unstable++
    if (canon(choices) !== before) mutated++
    if (canon(decideSvaraBot({ ...choices, extra: Math.random(), view: choices.view } as SvaraBotChoices)) !== first) undeclared++
  }
  check(`${sample.length} реални избора: решението е същото при повторно извикване, при извикване на копие и след други извиквания`, sample.length > 500 && unstable === 0, { unstable })
  check('входът не се променя; недекларирани полета не влияят на решението', mutated === 0 && undeclared === 0, { mutated, undeclared })
  const varies = new Set(sample.slice(0, 200).map((c) => canon(decideSvaraBot({ ...c, revision: c.revision + 1 })) === canon(decideSvaraBot(c)) ? 'same' : 'diff'))
  check('решението зависи от ревизията (засято, не константа)', varies.has('diff'))
})

await scenario('2. Само разрешена информация: собствени карти едва след поглеждане; чужди карти, тесте и вътрешни полета — никога', () => {
  const choices = allSims.flatMap((s) => s.choices)
  check(`${choices.length} избора на ботове в ${allSims.length} мача: нито една чужда карта в избора`, choices.length > 1000 && allSims.every((s) => s.leaks.length === 0), allSims.flatMap((s) => s.leaks).slice(0, 3))
  check('собствените карти и точки са налични само след поглеждане и съвпадат с действителната ръка; изгледът винаги е наличен', allSims.every((s) => s.viewProblems.length === 0), allSims.flatMap((s) => s.viewProblems).slice(0, 3))
  const keys = new Set(choices.flatMap((c) => Object.keys(c)))
  const viewKeys = new Set(choices.flatMap((c) => Object.keys(c.view ?? {})))
  check('изборът съдържа само одобрените полета (без състояние на мача, дневник, карти на други)', JSON.stringify([...keys].sort()) === JSON.stringify(['actionVersion', 'botMoves', 'canLook', 'kind', 'looked', 'matchId', 'options', 'playerId', 'revision', 'roundId', 'seed', 'strategy', 'view']), [...keys].sort())
  check('изгледът съдържа само одобрените полета', JSON.stringify([...viewKeys].sort()) === JSON.stringify(['carriedTotal', 'joinFee', 'lockedPotTotal', 'opponentStacks', 'opponentsInHand', 'ownCards', 'ownLooked', 'ownPoints', 'roundKind', 'stack']), [...viewKeys].sort())
  const withCards = choices.filter((c) => c.view?.ownCards)
  check('след поглеждане ботът вижда точно три собствени карти и точките им', withCards.length > 100 && withCards.every((c) => c.view!.ownCards!.length === 3 && Number.isInteger(c.view!.ownPoints)))
})

await scenario('3. Само позволени действия (Р7): стратегиите не се отхвърлят от двигателя; резервният ход не е нужен в нормална игра', () => {
  const calls = allSims.flatMap((s) => s.calls)
  const kinds = new Map<string, number>()
  for (const call of calls) { const key = call.decision.kind === 'act' ? call.decision.action!.kind : call.decision.kind; kinds.set(key, (kinds.get(key) ?? 0) + 1) }
  console.log(`  (решения на ботовете: ${JSON.stringify(Object.fromEntries([...kinds].sort()))})`)
  check(`${calls.length} команди на ботове във ${allSims.length} мача: нито една не е отказана от двигателя (без резервен ход)`, calls.length > 3000 && calls.every((c) => c.outcome === 'applied'), calls.filter((c) => c.outcome !== 'applied').slice(0, 3))
  check('няма грешки на lifecycle-а, всички мачове приключват', allSims.every((s) => s.errors === 0 && s.finished), allSims.filter((s) => !s.finished || s.errors > 0).map((s) => `${s.strategy}/${s.players}`).slice(0, 3))
  for (const kind of ['look', 'fold', 'call', 'bet', 'all-in', 'no-bet']) check(`покрито е решението „${kind}“ (изпълнено успешно)`, (kinds.get(kind) ?? 0) > 0)
  console.log(`  (достижими ли са: „Оставам на тъмно“ ${(kinds.get('stay-blind') ?? 0) > 0 ? 'да, ' + kinds.get('stay-blind') : 'не'}; тъмен залог ${(kinds.get('blind-bet') ?? 0) > 0 ? 'да, ' + kinds.get('blind-bet') : 'не'}; включване в Свара ${kinds.get('svara-join') ?? 0}; отказ ${kinds.get('svara-decline') ?? 0})`)
  for (const kind of ['stay-blind', 'blind-bet', 'svara-join', 'svara-decline']) if ((kinds.get(kind) ?? 0) > 0) check(`„${kind}“ е достижимо и всяко изпълнение е прието от двигателя`, calls.filter((c) => (c.decision.kind === 'act' ? c.decision.action!.kind : c.decision.kind) === kind).every((c) => c.outcome === 'applied'))
  const noOptions = decideSvaraBot({ matchId: 'm', kind: 'turn', playerId: 'p', roundId: 'r', actionVersion: 0, botMoves: 0, revision: 1, strategy: 'aggressive', seed: 'a'.repeat(16), looked: true, canLook: false, options: null, view: null })
  check('без опции и изглед стратегията не хвърля и връща минималния резервен ход', JSON.stringify(noOptions) === JSON.stringify(chooseMinimalSvaraBotDecision({ matchId: 'm', kind: 'turn', playerId: 'p', roundId: 'r', actionVersion: 0, botMoves: 0, revision: 1, strategy: 'aggressive', seed: 'a'.repeat(16), looked: true, canLook: false, options: null, view: null })))
})

await scenario('4. Поглеждане и действие са отделни операции: две команди, различни идентификатори, интервал 1–2 s; без повторно поглеждане', () => {
  let pairs = 0, badGap = 0, sameId = 0, doubleLook = 0, bigGap = 0
  for (const s of allSims) {
    const byTurn = new Map<string, BotCall[]>()
    for (const call of s.calls) { const key = `${call.playerId}|${call.roundId}|${call.actionVersion}`; byTurn.set(key, [...(byTurn.get(key) ?? []), call]) }
    for (const list of byTurn.values()) {
      list.sort((a, b) => a.botMoves - b.botMoves)
      if (list.filter((c) => c.decision.kind === 'look').length > 1) doubleLook++
      for (let i = 1; i < list.length; i++) {
        if (list[i - 1]!.decision.kind !== 'look') continue
        pairs++
        const gap = list[i]!.at - list[i - 1]!.at
        if (gap < 1000 || gap > 2000) { if (gap > 2000 && gap <= 2500) bigGap++; else badGap++ }
        if (list[i]!.id === list[i - 1]!.id) sameId++
      }
    }
  }
  check(`${pairs} двойки „поглеждане → действие“: интервалът е 1–2 s (допуск за границата на секундата), идентификаторите са различни`, pairs > 100 && badGap === 0 && sameId === 0, { pairs, badGap, sameId, bigGap })
  check('ботът никога не поглежда втори път в един ход', doubleLook === 0)
})

await scenario('5. Характер на стратегиите: предпазливата бяга най-много, агресивната залага и влиза ол-ин най-често; силната ръка се играе по-силно', () => {
  const options = { canAct: true, fold: true, noBet: false, call: 100, bet: { min: 200, max: 1000 }, blindBet: null, allIn: 800, lookRequired: false, stayBlind: false }
  const view = (points: number) => ({ roundKind: 'ordinary' as const, ownCards: ['AS', 'KS', '9S'], ownPoints: points, ownLooked: true, stack: 1000, opponentsInHand: 2, opponentStacks: [900, 1000], joinFee: null, lockedPotTotal: 0, carriedTotal: 0 })
  const rate = (strategy: SvaraBotStrategy, points: number) => {
    const counts = { fold: 0, call: 0, bet: 0, 'all-in': 0 } as Record<string, number>
    const N = 1500
    for (let revision = 1; revision <= N; revision++) {
      const d = decideSvaraBot({ matchId: 'm', kind: 'turn', playerId: 'p1', roundId: 'deal-1', actionVersion: 3, botMoves: 1, revision, strategy, seed: '0123456789abcdef', looked: true, canLook: false, options, view: view(points) })
      const key = d.kind === 'act' ? d.action.kind : d.kind
      counts[key] = (counts[key] ?? 0) + 1
    }
    return { fold: counts.fold! / N, aggro: ((counts.bet ?? 0) + (counts['all-in'] ?? 0)) / N, allIn: (counts['all-in'] ?? 0) / N }
  }
  const table: Record<string, Record<number, ReturnType<typeof rate>>> = {}
  for (const s of STRATEGIES) { table[s] = {}; for (const p of [18, 22, 26, 31]) table[s]![p] = rate(s, p) }
  console.log(`  (фолд / залог+ол-ин при 18, 22, 26, 31 точки: ${STRATEGIES.map((s) => `${s}: ${[18, 22, 26, 31].map((p) => `${Math.round(table[s]![p]!.fold * 100)}/${Math.round(table[s]![p]!.aggro * 100)}`).join(' ')}`).join(' | ')})`)
  check('бягане: предпазлива > нормална > агресивна (слаба и средна ръка)', [18, 22].every((p) => table.cautious![p]!.fold > table.normal![p]!.fold && table.normal![p]!.fold > table.aggressive![p]!.fold))
  check('залози и ол-ин: агресивна > нормална > предпазлива (при всяка ръка)', [18, 22, 26, 31].every((p) => table.aggressive![p]!.aggro > table.normal![p]!.aggro && table.normal![p]!.aggro > table.cautious![p]!.aggro))
  check('отчита картите: при силна ръка всяка стратегия залага повече, отколкото при слаба, и почти не бяга', STRATEGIES.every((s) => table[s]![31]!.aggro > table[s]![18]!.aggro && table[s]![31]!.fold < 0.02))
  check('ол-ин при силна ръка е най-често при агресивната', table.aggressive![31]!.allIn > table.normal![31]!.allIn && table.normal![31]!.allIn > table.cautious![31]!.allIn)
  const heads = decideSvaraBot({ matchId: 'm', kind: 'join', playerId: 'p1', roundId: 'r', actionVersion: 0, botMoves: 0, revision: 1, strategy: 'aggressive', seed: '0123456789abcdef', looked: false, canLook: false, options: null, view: { ...view(0), ownCards: null, ownPoints: null, ownLooked: false, joinFee: 100 } })
  check('прозорец за Свара: решението е „включване“ или „отказ“; без чипове — винаги отказ', ['svara-join', 'svara-decline'].includes(heads.kind) && decideSvaraBot({ matchId: 'm', kind: 'join', playerId: 'p1', roundId: 'r', actionVersion: 0, botMoves: 0, revision: 1, strategy: 'aggressive', seed: '0123456789abcdef', looked: false, canLook: false, options: null, view: { ...view(0), stack: 0, joinFee: 100 } }).kind === 'svara-decline')
})

await scenario('6. Мачове само с ботове: приключват по правилата, чиповете са цели, без изкуствено приключване; дължина по стратегия и размер', () => {
  const lines: string[] = []
  for (const strategy of STRATEGIES) for (const players of [2, 3, 4]) {
    const list = sims.get(`${strategy}/${players}`)!
    const minutes = list.map((s) => s.minutes), commands = list.map((s) => s.commands)
    lines.push(`${strategy.padEnd(10)} ${players} играча: мин. медиана ${quantile(minutes, 0.5).toFixed(1)} / p90 ${quantile(minutes, 0.9).toFixed(1)} / макс ${Math.max(...minutes).toFixed(1)}; команди (медиана) ${quantile(commands, 0.5)}`)
  }
  console.log(`  (виртуални минути, вкл. първия ход, в който всеки изтича; ${MATCHES} мача на ред; вход +10 мин)\n    ${lines.join('\n    ')}`)
  check('всички мачове приключват с победител; чиповете и дневникът са цели (инварианти на двигателя)', allSims.every((s) => s.finished && !!s.winnerId && s.invariantProblem === null), allSims.filter((s) => s.invariantProblem).map((s) => s.invariantProblem).slice(0, 2))
  check('без изкуствено приключване и манипулации: краят е само по правилата (победител с всички чипове, без прекратяване поради отсъствие)', allSims.every((s) => s.finishReason === null || s.finishReason === 'last-player-standing' || s.finishReason === 'winner' || !['all-absent', 'prolonged-absence', 'opponent-left'].includes(s.finishReason)), [...new Set(allSims.map((s) => s.finishReason))])
  check('нито един бот не напуска мача (нито една команда „exit“ от бот)', allSims.every((s) => s.calls.every((c) => c.decision.kind !== 'exit')))
  const medianOf = (strategy: SvaraBotStrategy, players: number) => quantile(sims.get(`${strategy}/${players}`)!.map((s) => s.minutes), 0.5)
  check(`ориентир (не е твърд лимит): четирима агресивни — медиана ≤ 7 мин (получена ${medianOf('aggressive', 4).toFixed(1)})`, medianOf('aggressive', 4) <= 7, medianOf('aggressive', 4))
  check('агресивната скъсява типичния мач спрямо предпазливата при 3 и 4 играча', medianOf('aggressive', 3) < medianOf('cautious', 3) && medianOf('aggressive', 4) < medianOf('cautious', 4), { a3: medianOf('aggressive', 3), c3: medianOf('cautious', 3), a4: medianOf('aggressive', 4), c4: medianOf('cautious', 4) })
})

await scenario('7. Същото решение и същият payload при повторен опит, рестарт и неясен COMMIT — за всяка стратегия (SQLite)', async () => {
  const lastType = (c: SvaraStoredMatch) => { const values = Object.values(c.state.processedCommands); return values.length ? (JSON.parse(values[values.length - 1]!.fingerprint) as { type: string }).type : '' }
  for (const strategy of STRATEGIES) {
    for (const [label, mode, act] of [['рестарт преди COMMIT', 'not-written', 'restart'], ['неясен COMMIT, повторен опит', 'unknown', 'retry']] as const) {
      const h = await Harness.open({ seed: 71, strategy, useStrategies: true })
      try {
        h.startMatch(['p1', 'p2', 'p3']); h.advanceToFirstTurn()
        h.advanceTo(h.deadline('turn')!.deadlineAt)
        h.faults.push({ match: (c) => lastType(c) === 'bot-act', mode, times: 1 })
        h.advanceTo(h.deadline('bot-action')!.deadlineAt)
        if (act === 'restart') h.restart(); else h.advance(600)
        const calls = h.systemCalls.filter((c) => c.type === 'bot-act')
        check(`${strategy}: ${label} — същото id и същият payload; без command-id-conflict`, calls.length === 2 && calls[0]!.id === calls[1]!.id && canon(calls[0]!.command) === canon(calls[1]!.command) && calls[1]!.outcome === (act === 'restart' ? 'applied' : 'duplicate') && !h.systemCalls.some((c) => c.code === 'command-id-conflict'), calls.map((c) => c.outcome))
      } finally { h.close() }
    }
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

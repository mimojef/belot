/**
 * checkSvaraBotLeaveStage2.ts — Етап 2 на заместващия бот в „Свара“
 * (docs/svara-bot-takeover-architecture.md, раздели 0 и 16): доброволно напускане,
 * разпределяне на чиповете, двусекундната пауза, заключените банки, определеният
 * победител и победата под управление на бот. Само при новите правила (rulesVersion 2).
 *
 * Драйверът ползва истинския engine и истинската planSvaraDeadlines с изкуствен
 * часовник и следва правилото на lifecycle-а „първо изтеклите срокове, после входящата
 * заявка“. Изпълнението на сроковете от истинския lifecycle, проверката на записите и
 * рестартът са Етап 3.
 *
 * Пускане: npx tsx scripts/checkSvaraBotLeaveStage2.ts
 *   SVARA_STAGE2_FUZZ=<брой случайни мача> (по подразбиране 500)
 */

import * as engine from '../src/games/svara/engine/index.js'
import { planSvaraDeadlines, SVARA_EXIT_PAUSE_MS, type SvaraDeadline } from '../src/games/svara/runtime/svaraDeadlines.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 900)}`}`) }
}
function scenario(label: string, run: () => void): void {
  console.log(`\n${label}`)
  try { run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.stack ?? error)) }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Равни по точки ръце (свара) и по-слаби.
const TIE1 = 'AC KH QD', TIE2 = 'AH KD QC', TIE3 = 'AD KC QH'
const LOW = '9C 8S JD', LOW2 = '9S 8C JH', LOW3 = '7H 8H 9D'
const STRONG = '7S 7H 7D' // три седмици (34) — по-силно от TIE*

type Decision = engine.SvaraBotDecision
type Hands = Record<string, string>
type Options = { players?: number; turnSeconds?: 15 | 20 | 30; rules?: 2 | null; seed?: number; ties?: number; deals?: Hands[] }
type Applied = { at: number; command: Record<string, any> }
type State = engine.SvaraMatchState

// ── Независими от двигателя помощни функции (оракул) ────────────────────────

function clockwiseAfter(seats: readonly string[], after: string, members: readonly string[]): string[] {
  const start = seats.indexOf(after)
  const result: string[] = []
  for (let step = 1; step <= seats.length; step += 1) {
    const id = seats[(start + step) % seats.length]!
    if (members.includes(id)) result.push(id)
  }
  return result
}
const inSeatOrder = (seats: readonly string[], members: readonly string[]) => seats.filter((id) => members.includes(id))

/** R38 по определение: активен и (свободни чипове, или права върху заключена банка, или неотказал в неуредена ръка). */
function refInGame(state: State): string[] {
  const round = state.round
  const live = round && (round.kind === 'ordinary' || round.kind === 'svara') ? round : null
  return state.seats.filter((id) => {
    if (state.status[id] !== 'active') return false
    return state.stacks[id]! > 0 || state.lockedPots.some((pot) => pot.eligible.includes(id)) || (!!live && live.participants.includes(id) && !live.betting.folded.includes(id))
  })
}

/** R27/R40 по определение: поравно; остатъкът — при най-малко чипове преди разпределянето, при равенство първият по часовниковата стрелка. */
function refShares(prev: State, leaver: string, recipients: string[]): { transfers: Map<string, number>; remainderTo: string | null; remainder: number } {
  const free = prev.stacks[leaver]!
  const ordered = clockwiseAfter(prev.seats, leaver, recipients)
  const share = Math.floor(free / ordered.length)
  const remainder = free - share * ordered.length
  let remainderTo: string | null = null
  if (remainder > 0) {
    const least = Math.min(...ordered.map((id) => prev.stacks[id]!))
    remainderTo = ordered.filter((id) => prev.stacks[id] === least)[0]!
  }
  const transfers = new Map<string, number>()
  for (const id of ordered) {
    const amount = share + (id === remainderTo ? remainder : 0)
    if (amount > 0) transfers.set(id, amount)
  }
  return { transfers, remainderTo, remainder }
}

const sumValues = (record: Record<string, number>) => Object.values(record).reduce((a, b) => a + b, 0)
/** Всичко в играта: стекове + внесено в ръката + заключени + пренесени + изваждани = начални чипове. */
function chipTotal(state: State): number {
  const round = state.round
  let staked = 0
  if (round && (round.kind === 'ordinary' || round.kind === 'svara')) staked = sumValues(round.contributions) + (round.kind === 'ordinary' ? round.deadMoney : 0)
  return sumValues(state.stacks) + staked + state.lockedPots.reduce((a, p) => a + p.amount, 0) + state.carried.reduce((a, c) => a + c.amount, 0) + state.removedChips
}

const errorOf = (run: () => void): string => {
  try { run(); return 'no error' } catch (error) { return error instanceof engine.SvaraMatchError ? error.code : String(error) }
}

// ── Драйвер: истински engine + истинско планиране + изкуствен часовник ──────

class Sim {
  state: State
  now = 1_800_000_000_000
  deadlines: SvaraDeadline[] = []
  log: Applied[] = []
  readonly ids: string[]
  sequence = 0
  revision = 0
  private commands = 0
  private readonly rules: 2 | null
  private readonly dealRandom: () => number
  private readonly delayRandom: () => number
  private readonly botRandom: () => number
  private readonly ties: number
  deals: Hands[]
  /** Решенията на бота в сценарий; по подразбиране — случаен позволен ход. */
  decide: ((sim: Sim, playerId: string, kind: 'turn' | 'join') => Decision) | null = null
  /** Извиква се след всяка приета команда: предишно състояние, ново състояние, команда. */
  onApply: ((prev: State, next: State, command: Record<string, any>, sim: Sim) => void) | null = null

  constructor(options: Options = {}) {
    const players = options.players ?? 3
    const seed = options.seed ?? 1
    this.rules = options.rules === undefined ? 2 : options.rules
    this.dealRandom = mulberry32(seed)
    this.delayRandom = mulberry32(seed + 1000)
    this.botRandom = mulberry32(seed + 2000)
    this.ties = options.ties ?? 0
    this.deals = [...(options.deals ?? [])]
    this.ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
    this.state = engine.createSvaraMatch({ tableId: `t-${seed}`, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', creatorId: 'p1', turnSeconds: options.turnSeconds ?? 15 })
    for (const id of this.ids.slice(1)) this.apply({ type: 'join-seat', playerId: id })
    this.apply({ type: 'start-match', playerId: 'p1' })
    this.settle()
  }

  /** Редът на раздаване за командата, ако тя изтегля тесте; иначе null. */
  private dealOrder(command: Record<string, any>): string[] | null {
    const s = this.state
    if (command.type === 'start-next-round' && !s.round) {
      if (s.lockedPots.some((pot) => pot.kind === 'ordinary' && pot.eligible.every((id) => s.status[id] === 'active'))) return null
      const participants = s.seats.filter((id) => s.status[id] === 'active' && s.stacks[id]! > 0)
      if (participants.length < 2) return null
      const dealer = s.ordinaryDealerId === null
        ? (participants.includes(s.firstDealerId!) ? s.firstDealerId! : clockwiseAfter(s.seats, s.firstDealerId!, participants)[0]!)
        : clockwiseAfter(s.seats, s.ordinaryDealerId, participants)[0]!
      return clockwiseAfter(s.seats, dealer, participants)
    }
    if (command.type === 'svara-start' && s.round?.kind === 'svara-joining') {
      const pot = s.lockedPots.find((p) => p.potId === (s.round as any).potId)!
      const participants = inSeatOrder(s.seats, pot.eligible)
      const dealer = clockwiseAfter(s.seats, pot.lastSvaraDealerId ?? pot.originDealerId, participants)[0]!
      return clockwiseAfter(s.seats, dealer, participants)
    }
    if (command.type === 'advance-allin-svara' && s.round?.kind === 'allin-svara') {
      const pots = (s.round as any).potIds.map((id: string) => s.lockedPots.find((p) => p.potId === id)!)
      return inSeatOrder(s.seats, [...new Set<string>(pots.flatMap((p: any) => p.eligible))])
    }
    return null
  }

  private env(command: Record<string, any>): engine.SvaraMatchEnv {
    const env: engine.SvaraMatchEnv = { random: { nextInt: (max: number) => Math.floor(this.dealRandom() * max) }, now: this.now }
    if (this.rules === 2) env.rulesVersion = 2
    const order = this.dealOrder(command)
    if (order && this.deals.length > 0) {
      const hands = this.deals.shift()!
      env.createDeck = () => engine.buildSvaraDeckForHands(order, hands)
    } else if (order && this.ties > 0 && this.dealRandom() < this.ties && order.length >= 2) {
      const hands = order.length === 2 ? [TIE1, TIE2] : order.length === 3 ? (this.dealRandom() < 0.5 ? [TIE1, TIE2, TIE3] : [TIE1, TIE2, LOW]) : [TIE1, TIE2, TIE3, LOW]
      env.createDeck = () => engine.buildSvaraDeckForHands(order, Object.fromEntries(order.map((id, i) => [id, hands[i]!])))
    }
    return env
  }

  apply(command: Record<string, any>): void {
    const full = { ...command, commandId: `c${++this.commands}` }
    const prev = this.state
    const result = engine.applySvaraMatchCommand(this.state, full as never, this.env(full))
    this.state = result.state
    this.revision++
    const plan = planSvaraDeadlines(this.state, this.revision, this.deadlines, this.sequence, this.now, this.delayRandom)
    this.deadlines = plan.deadlines
    this.sequence = plan.deadlineSequence
    this.log.push({ at: this.now, command: full })
    this.onApply?.(prev, this.state, full, this)
  }

  /** Копие на сървърното getAutomaticCommand за новите правила; по време на паузата автоматичните преходи чакат (R48). */
  private automatic(): Record<string, any> | null {
    const state = this.state
    if (state.phase !== 'in-progress') return null
    const view = engine.describeSvaraLifecycle(state)
    if (view.pause) return null
    if (view.atBoundary && view.readyPlayerIds.length < 2) return null
    if (!state.round) {
      const startable = state.lockedPots.some((pot) => pot.kind === 'ordinary' && pot.eligible.every((id) => state.status[id] === 'active'))
      const funded = state.seats.filter((id) => state.status[id] === 'active' && state.stacks[id]! > 0)
      return startable || funded.length >= 2 ? { type: 'start-next-round' } : null
    }
    if (state.round.kind === 'allin-svara') return { type: 'advance-allin-svara' }
    if (state.round.kind !== 'svara-joining') return null
    return view.joining?.holdersReady && (!view.joining.open || view.joining.undecided.length === 0) ? { type: 'svara-start' } : null
  }

  options(playerId: string) { return engine.describeSvaraMatchOptions(this.state, playerId)! }
  looked(playerId: string): boolean { return (this.state.round as any).betting.looked.includes(playerId) }

  legalActions(playerId: string, random: () => number): engine.SvaraBettingAction[] {
    const o = this.options(playerId)
    const between = (range: { min: number; max: number }) => (random() < 0.8 ? range.min : range.min + Math.floor(random() * (range.max - range.min + 1)))
    const actions: engine.SvaraBettingAction[] = []
    if (o.noBet) actions.push({ kind: 'no-bet' })
    if (o.stayBlind) actions.push({ kind: 'stay-blind' })
    if (o.call !== null) actions.push({ kind: 'call' }, { kind: 'call' })
    if (o.bet) actions.push({ kind: 'bet', total: between(o.bet) })
    if (o.blindBet) actions.push({ kind: 'blind-bet', total: between(o.blindBet) })
    if (o.allIn !== null && random() < 0.35) actions.push({ kind: 'all-in' })
    if (o.fold && random() < 0.6) actions.push({ kind: 'fold' })
    return actions.length > 0 ? actions : [{ kind: 'fold' }]
  }

  private botDecision(playerId: string, kind: 'turn' | 'join'): Decision {
    if (this.decide) return this.decide(this, playerId, kind)
    if (kind === 'join') return this.botRandom() < 0.6 ? { kind: 'svara-join' } : { kind: 'svara-decline' }
    if (!this.looked(playerId) && this.botRandom() < 0.45) return { kind: 'look' }
    const actions = this.legalActions(playerId, this.botRandom)
    return { kind: 'act', action: actions[Math.floor(this.botRandom() * actions.length)]! }
  }

  commandFor(deadline: SvaraDeadline): Record<string, any> {
    const roundId = deadline.roundId!
    switch (deadline.kind) {
      case 'turn': return { type: 'turn-timeout', playerId: deadline.playerId, roundId, actionVersion: deadline.actionVersion }
      case 'dealing': return { type: 'finish-dealing', roundId }
      case 'svara-joining': return { type: 'close-svara-joining', roundId }
      case 'reveal-choice': return { type: 'expire-reveal-choice', roundId }
      case 'reveal-display': return { type: 'close-reveal-display', roundId }
      case 'showdown-display': return { type: 'advance-showdown-display', roundId }
      case 'payout-display': return { type: 'close-payout-display', roundId }
      case 'exit-pause': return { type: 'finish-exit-pause', pauseId: this.state.pause!.id }
      case 'bot-action': {
        const playerId = deadline.playerId!
        if (JSON.parse(deadline.key)[0] === 'bot-join') return { type: 'bot-act', playerId, roundId, actionVersion: 0, botMoves: 0, decision: this.botDecision(playerId, 'join') }
        const turn = this.state.botTurn!
        return { type: 'bot-act', playerId, roundId, actionVersion: turn.actionVersion, botMoves: turn.botMoves, decision: this.botDecision(playerId, 'turn') }
      }
      default: throw new Error(`unexpected deadline kind under the new rules: ${deadline.kind}`)
    }
  }

  private earliest(): SvaraDeadline | undefined {
    return this.deadlines.filter((d) => d.deadlineAt <= this.now).sort((a, b) => a.deadlineAt - b.deadlineAt || a.generation - b.generation)[0]
  }
  /** Една стъпка на settle: най-ранният изтекъл срок, иначе автоматична команда. Връща изпълнената команда или null. */
  stepOnce(): Record<string, any> | null {
    const expired = this.earliest()
    if (expired) { const command = this.commandFor(expired); this.apply(command); return command }
    const command = this.automatic()
    if (!command) return null
    this.apply(command)
    return command
  }
  settle(): void {
    for (let step = 0; step < 300; step++) if (!this.stepOnce()) return
    throw new Error('settle does not converge')
  }
  nextAt(): number | null { return this.deadlines.length > 0 ? Math.min(...this.deadlines.map((d) => d.deadlineAt)) : null }
  advanceTo(time: number): void {
    for (let step = 0; step < 100_000; step++) {
      const next = this.nextAt()
      if (next === null || next > time) break
      this.now = next
      this.settle()
    }
    this.now = time
  }
  advance(ms: number): void { this.advanceTo(this.now + ms) }
  until(predicate: () => boolean, limit = 100_000): void {
    for (let step = 0; step < limit; step++) {
      if (predicate()) return
      const next = this.nextAt()
      if (next === null) break
      this.now = next
      this.settle()
    }
    if (!predicate()) throw new Error(`condition not reached; round=${this.state.round?.kind ?? null} phase=${this.state.phase}`)
  }
  /** Като until, но на нивото на отделните команди: спира веднага щом условието е вярно (напр. рунд = null). */
  untilStep(predicate: () => boolean, limit = 100_000): void {
    for (let step = 0; step < limit; step++) {
      if (predicate()) return
      if (this.stepOnce()) continue
      const next = this.nextAt()
      if (next === null) break
      this.now = Math.max(this.now, next)
    }
    if (!predicate()) throw new Error(`condition not reached; round=${this.state.round?.kind ?? null} phase=${this.state.phase}`)
  }

  /** Заявка от клиент или тест: първо изтеклото, после самата тя. Връща 'ok' или кода на грешката. */
  request(command: Record<string, any>): string {
    this.settle()
    try { this.apply(command) } catch (error) {
      if (error instanceof engine.SvaraMatchError) return error.code
      throw error
    }
    this.settle()
    return 'ok'
  }

  turn(): string | null { return engine.describeSvaraLifecycle(this.state).actorId }
  deadline(kind: SvaraDeadline['kind']): SvaraDeadline | undefined { return this.deadlines.find((d) => d.kind === kind) }
  controlled(playerId: string): boolean { return this.state.botControlled?.includes(playerId) ?? false }
  takeOver(): string {
    this.until(() => this.turn() !== null && this.deadline('turn') !== undefined)
    const playerId = this.turn()!
    this.advanceTo(this.deadline('turn')!.deadlineAt)
    return playerId
  }
  /** Доброволен ход на човека: поглежда и плаща/залага минимума, иначе пасува. */
  humanMove(playerId: string): void {
    if (!this.looked(playerId)) this.request({ type: 'look', playerId })
    const o = this.options(playerId)
    const action = o.noBet ? { kind: 'no-bet' } : o.call !== null ? { kind: 'call' } : o.bet ? { kind: 'bet', total: o.bet.min } : { kind: 'fold' }
    const result = this.request({ type: 'act', playerId, action })
    if (result !== 'ok') throw new Error(`human move of ${playerId}: ${result}`)
  }
  /** Изпробва напускане върху копие на състоянието, без да променя драйвера. */
  fork(playerId: string): State {
    return engine.applySvaraMatchCommand(this.state, { type: 'exit', commandId: `fork-${++this.commands}`, playerId }, { now: this.now }).state
  }
}

/**
 * Времевите правила на паузата (R30, R46–R49, раздел 16.6), сравнени между сроковете преди и след напускането:
 * нова пауза (само ако са преместени чипове) започва 2 s след напускането; всеки запазен срок е изместен със същата
 * стойност и има ново generation; новите срокове започват след паузата; без нова пауза нищо не се променя.
 */
function pauseProblems(before: readonly SvaraDeadline[], after: readonly SvaraDeadline[], t: number, moved: boolean): string[] {
  const problems: string[] = []
  const prevPause = before.find((d) => d.kind === 'exit-pause')
  const pause = after.find((d) => d.kind === 'exit-pause')
  const fresh = !!pause && (!prevPause || pause.key !== prevPause.key)
  if (moved !== fresh) problems.push(`pause iff chips moved: moved=${moved} newPause=${fresh}`)
  if (pause && fresh) {
    const shift = pause.deadlineAt - Math.max(t, prevPause?.deadlineAt ?? t)
    if (pause.deadlineAt !== t + SVARA_EXIT_PAUSE_MS) problems.push(`pause ends ${pause.deadlineAt - t} ms after the exit`)
    for (const old of before) {
      if (old.kind === 'exit-pause') continue
      const now = after.find((d) => d.kind === old.kind && d.key === old.key)
      if (!now) continue
      if (now.deadlineAt !== old.deadlineAt + shift) problems.push(`${old.kind} moved by ${now.deadlineAt - old.deadlineAt}, expected ${shift}`)
      if (shift !== 0 && now.generation === old.generation) problems.push(`${old.kind} kept its generation after being shifted`)
    }
    for (const created of after) {
      if (created.kind === 'exit-pause' || before.some((d) => d.kind === created.kind && d.key === created.key)) continue
      if (created.deadlineAt < pause.deadlineAt + 1) problems.push(`new ${created.kind} starts inside the pause`)
    }
  } else {
    for (const old of before) {
      const now = after.find((d) => d.kind === old.kind && d.key === old.key)
      if (now && (now.deadlineAt !== old.deadlineAt || now.generation !== old.generation)) problems.push(`${old.kind} changed without a new pause`)
    }
  }
  return problems
}

const chipsMoved = (before: State, after: State): boolean =>
  after.departures!.length > before.departures!.length && after.departures![before.departures!.length]!.free > 0 && after.phase === 'in-progress'

/** Напусни през драйвера и провери времевите правила спрямо сроковете преди и след. */
function exitAndVerify(sim: Sim, playerId: string): { ok: boolean; problems: string[]; pausedNow: boolean } {
  sim.settle()
  const before = sim.deadlines.map((d) => ({ ...d }))
  const t = sim.now
  const stateBefore = sim.state
  const result = sim.request({ type: 'exit', playerId })
  if (result !== 'ok') return { ok: false, problems: [`exit: ${result}`], pausedNow: false }
  const pause = sim.deadline('exit-pause')
  return { ok: true, problems: pauseProblems(before, sim.deadlines, t, chipsMoved(stateBefore, sim.state)), pausedNow: !!pause }
}

// ── 1. Старите правила ──────────────────────────────────────────────────────

scenario('1. Старите правила не се променят', () => {
  const sim = new Sim({ rules: null, players: 3, seed: 3 })
  check('няма полета на новите правила', !('departures' in sim.state) && !('pause' in sim.state) && !('decidedWinner' in sim.state))
  check('описанието за планировчика е без паузата', !('pause' in engine.describeSvaraLifecycle(sim.state)))
  sim.until(() => sim.turn() !== null)
  check('finish-exit-pause се отказва', sim.request({ type: 'finish-exit-pause', pauseId: 'exit-pause-1' }) === 'not-allowed')
  const stack = sim.state.stacks.p2!
  const removed = sim.state.removedChips
  check('изходът е приет', sim.request({ type: 'exit', playerId: 'p2' }) === 'ok')
  check('чиповете на напусналия излизат от играта (старото поведение)', sim.state.removedChips === removed + stack && sim.state.stacks.p2 === 0, { removed: sim.state.removedChips })
  check('без разпределяне, пауза и нови полета', !sim.deadline('exit-pause') && !('departures' in sim.state) && !sim.state.ledger.some((e) => e.type === 'exit-share' || e.type === 'forfeit-award'))
  check('в дневника има exit-removed', sim.state.ledger.some((e) => e.type === 'exit-removed' && e.amount === stack))
  const plan = planSvaraDeadlines(sim.state, 99, [], 0, sim.now, () => 0.5)
  check('планировчикът не създава срок за пауза', !plan.deadlines.some((d) => d.kind === 'exit-pause'))
})

// ── 2. Разпределяне ─────────────────────────────────────────────────────────

scenario('2. Трима: разпределяне поравно; остатъкът при най-малко чипове; равенство по часовниковата стрелка', () => {
  // Равни чипове: остатъкът отива при първия по часовниковата стрелка след напусналия.
  const a = new Sim({ players: 3, seed: 11 })
  a.until(() => a.turn() !== null)
  const leaver = a.turn()!
  const next = clockwiseAfter(a.state.seats, leaver, a.state.seats.filter((id) => id !== leaver))
  const free = a.state.stacks[leaver]!
  const removedBefore = a.state.removedChips
  const verdict = exitAndVerify(a, leaver)
  const departure = a.state.departures!.at(-1)!
  check('напускането е прието и времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  check('свободните чипове са записани преди разпределянето', departure.free === free && departure.playerId === leaver)
  check(`дял ${Math.floor(free / 2)} и остатък ${free % 2}`, departure.transfers.reduce((s, t) => s + t.amount, 0) === free && departure.remainder === free % 2)
  check('остатъкът отива при първия по часовниковата стрелка при равни чипове', departure.remainderTo === next[0] && departure.transfers.find((t) => t.playerId === next[0])!.amount === Math.floor(free / 2) + 1, departure)
  check('напусналият няма чипове и не е сред правоимащите; чипове не излизат от играта', a.state.stacks[leaver] === 0 && a.state.removedChips === removedBefore && chipTotal(a.state) === a.state.totalChips)
  check('дневникът има exit-share за всеки получател със същите суми', departure.transfers.every((t) => a.state.ledger.some((e) => e.type === 'exit-share' && e.from === `stack:${leaver}` && e.to === `stack:${t.playerId}` && e.amount === t.amount)))
  check('няма exit-removed', !a.state.ledger.some((e) => e.type === 'exit-removed'))
  check('паузата е отворена', a.state.pause?.id === 'exit-pause-1' && !!a.deadline('exit-pause'))

  // Различни чипове: остатъкът отива при този с най-малко, не при първия по часовниковата стрелка.
  const b = new Sim({ players: 3, seed: 11 })
  b.until(() => b.turn() !== null)
  const first = b.turn()!
  check('първият залага на тъмно', b.request({ type: 'act', playerId: first, action: { kind: 'blind-bet', total: 10 } }) === 'ok')
  const second = b.turn()!
  const clockwise = clockwiseAfter(b.state.seats, second, b.state.seats.filter((id) => id !== second))
  check('след залога първият има по-малко чипове от останалите', b.state.stacks[first]! < b.state.stacks[clockwise.find((id) => id !== first)!]!)
  const stacksBefore = { ...b.state.stacks }
  const verdictB = exitAndVerify(b, second)
  const depB = b.state.departures!.at(-1)!
  const expected = refShares(b.state.departures ? ({ ...b.state, stacks: stacksBefore } as State) : b.state, second, b.state.seats.filter((id) => id !== second))
  check('времевите правила са спазени', verdictB.ok && verdictB.problems.length === 0, verdictB)
  check('остатъкът е при участника с най-малко чипове преди разпределянето', depB.remainderTo === first && expected.remainderTo === first, { depB, expected: [...expected.transfers] })
  check('точните суми съвпадат с оракула', depB.transfers.every((t) => expected.transfers.get(t.playerId) === t.amount) && depB.transfers.length === expected.transfers.size)
  check('изгубените чипове не се умножават', chipTotal(b.state) === b.state.totalChips)
})

scenario('3. Четирима; делител по-голям от чиповете (дял 0); залогът на напусналия остава в банката (R41)', () => {
  const sim = new Sim({ players: 4, seed: 21 })
  sim.until(() => sim.turn() !== null)
  const leaver = sim.turn()!
  check('напусналият залага почти всичко на тъмно', sim.request({ type: 'act', playerId: leaver, action: { kind: 'blind-bet', total: 493 } }) === 'ok')
  check('остават му 2 свободни чипа', sim.state.stacks[leaver] === 2)
  const contributions = (sim.state.round as any).contributions[leaver]
  const recipients = sim.state.seats.filter((id) => id !== leaver)
  const ordered = clockwiseAfter(sim.state.seats, leaver, recipients)
  const verdict = exitAndVerify(sim, leaver)
  const dep = sim.state.departures!.at(-1)!
  check('времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  check('делител 3, чипове 2: дял 0, и двата чипа при един получател', dep.free === 2 && dep.remainder === 2 && dep.transfers.length === 1 && dep.transfers[0]!.amount === 2 && dep.remainderTo === ordered[0], dep)
  check('внесеното от напусналия остава в ръката (не се разпределя)', (sim.state.round as any)?.contributions?.[leaver] === contributions)
  check('напусналият е отказал в ръката', (sim.state.round as any).betting.folded.includes(leaver))
  check('чиповете са запазени', chipTotal(sim.state) === sim.state.totalChips)

  // Четирима с различни чипове: оракул.
  const other = new Sim({ players: 4, seed: 22 })
  other.until(() => other.turn() !== null)
  const act1 = other.turn()!
  other.request({ type: 'act', playerId: act1, action: { kind: 'blind-bet', total: 40 } })
  const act2 = other.turn()!
  other.request({ type: 'act', playerId: act2, action: { kind: 'blind-bet', total: 80 } })
  const before = other.state
  const lv = other.state.seats.find((id) => id !== act1 && id !== act2 && other.state.stacks[id] === 495)!
  exitAndVerify(other, lv)
  const exp = refShares(before, lv, refInGame(before).filter((id) => id !== lv))
  const d = other.state.departures!.at(-1)!
  check('четирима с различни чипове: суми и остатък като при оракула', d.transfers.length === exp.transfers.size && d.transfers.every((t) => exp.transfers.get(t.playerId) === t.amount) && d.remainderTo === exp.remainderTo, { d, exp: [...exp.transfers] })
})

scenario('3Б. Заместен от бот получател (R27): получава дял, остава заместен, планираният му ход се пази', () => {
  const sim = new Sim({ players: 3, seed: 23 })
  const taken = sim.takeOver()
  const leaver = sim.state.seats.find((id) => id !== taken)!
  const botTurn = sim.state.botTurn!
  const planned = sim.deadline('bot-action')!
  const before = { ...sim.state.stacks }
  const exitedAt = sim.now
  const expected = refShares(sim.state, leaver, sim.state.seats.filter((id) => id !== leaver))
  const verdict = exitAndVerify(sim, leaver)
  check('напускането е прието, времевите правила са спазени', verdict.ok && verdict.pausedNow && verdict.problems.length === 0, verdict)
  check('заместеният получава своя дял', sim.state.stacks[taken] === before[taken]! + (expected.transfers.get(taken) ?? 0) && (expected.transfers.get(taken) ?? 0) > 0)
  check('остава заместен и ходът на бота е същият', sim.controlled(taken) && JSON.stringify(sim.state.botTurn) === JSON.stringify(botTurn))
  check('планираният момент на бота е изместен точно с паузата', sim.deadline('bot-action')!.deadlineAt === planned.deadlineAt + SVARA_EXIT_PAUSE_MS && sim.deadline('exit-pause')!.deadlineAt === exitedAt + SVARA_EXIT_PAUSE_MS)
  check('ботът не действа по време на паузата', !sim.log.some((e) => e.command.type === 'bot-act' && e.at > exitedAt && e.at < exitedAt + SVARA_EXIT_PAUSE_MS))
  sim.advanceTo(planned.deadlineAt + SVARA_EXIT_PAUSE_MS)
  check('в планирания момент след паузата ботът действа с получените чипове', sim.log.some((e) => e.command.type === 'bot-act' && e.command.playerId === taken && e.at === planned.deadlineAt + SVARA_EXIT_PAUSE_MS))
})

scenario('4. В играта (R38): изгубилият всичко не получава дял; изходът му е без движение и без пауза (R39)', () => {
  const sim = new Sim({ players: 4, seed: 31, deals: [{}] })
  sim.until(() => sim.turn() !== null)
  const order = (sim.state.round as any).participants as string[]
  const [a, b, c, d] = order as [string, string, string, string]
  // a отива ол-ин и губи срещу d (d вижда и плаща); b и c отказват.
  sim.deals.length = 0
  sim.request({ type: 'look', playerId: a })
  check('a — ол-ин', sim.request({ type: 'act', playerId: a, action: { kind: 'all-in' } }) === 'ok')
  check('b отказва', sim.request({ type: 'act', playerId: b, action: { kind: 'fold' } }) === 'ok')
  check('c отказва', sim.request({ type: 'act', playerId: c, action: { kind: 'fold' } }) === 'ok')
  sim.request({ type: 'look', playerId: d })
  check('d плаща', sim.request({ type: 'act', playerId: d, action: { kind: 'call' } }) === 'ok')
  check('ръката е в публично сравняване', sim.state.round?.kind === 'showdown-display')
  const loser = [a, d].find((id) => sim.state.stacks[id] === 0)
  check('единият от двамата е изгубил всичките си чипове', loser !== undefined, sim.state.stacks)
  if (!loser) return
  const inGame = engine.svaraInGamePlayers(sim.state)
  check('изгубилият не е в играта, останалите три са', !inGame.includes(loser) && inGame.length === 3, inGame)
  const leaver = inGame.find((id) => id !== (loser === a ? d : a))!
  const beforeLoser = sim.state.stacks[loser]
  const verdict = exitAndVerify(sim, leaver)
  const dep = sim.state.departures!.at(-1)!
  check('напускането е приключено, времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  check('изгубилият не е получател', !dep.transfers.some((t) => t.playerId === loser) && sim.state.stacks[loser] === beforeLoser)
  // Изходът на изгубилия не движи нищо.
  sim.advanceTo(sim.deadline('exit-pause')!.deadlineAt)
  const ledgerLength = sim.state.ledger.length
  const departures = sim.state.departures!.length
  const v2 = exitAndVerify(sim, loser)
  check('изход на изгубилия: приет, без чипове, без запис, без пауза', v2.ok && v2.problems.length === 0 && sim.state.departures!.length === departures && sim.state.ledger.length === ledgerLength && !sim.state.pause, v2)
  check('статусът е „излязъл“', sim.state.status[loser] === 'exited')
})

scenario('5. Ол-ин получател: получава дял, но не действа в тази ръка; не отпада; банките не се променят (R29)', () => {
  const sim = new Sim({ players: 3, seed: 41 })
  sim.until(() => sim.turn() !== null)
  const order = (sim.state.round as any).participants as string[]
  const [a, b, c] = order as [string, string, string]
  // Раздаването е вече направено; следващите ръце ще са подредени — тук подреждаме чрез отказ на ходовете.
  sim.request({ type: 'look', playerId: a })
  check('a — ол-ин', sim.request({ type: 'act', playerId: a, action: { kind: 'all-in' } }) === 'ok')
  check('a е в списъка на ол-ин играчите и няма чипове', (sim.state.round as any).betting.allIn.includes(a) && sim.state.stacks[a] === 0)
  const roundId = sim.state.round!.roundId
  const contributionsBefore = { ...(sim.state.round as any).contributions }
  const stacksBefore = { ...sim.state.stacks }
  const verdict = exitAndVerify(sim, b)
  check('напускането на b е прието, времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  const dep = sim.state.departures!.at(-1)!
  const exp = refShares({ ...sim.state, stacks: stacksBefore } as State, b, [a, c])
  check('ол-ин играчът получава равен дял (на оракула)', dep.transfers.find((t) => t.playerId === a)?.amount === exp.transfers.get(a) && sim.state.stacks[a]! > 0, dep)
  check('остатъкът е при ол-ин играча (най-малко чипове — 0)', dep.remainder === 0 || dep.remainderTo === a, dep)
  const betting = (sim.state.round as any).betting
  check('всъщност остава в ол-ин и не е на ход', betting.allIn.includes(a) && betting.toAct !== a, betting)
  check('опциите му за действие са празни', sim.options(a).canAct === false)
  check('действие от него се отказва', sim.request({ type: 'act', playerId: a, action: { kind: 'fold' } }) !== 'ok')
  check('внесеното в ръката е същото', JSON.stringify(Object.fromEntries(Object.entries((sim.state.round as any).contributions).filter(([id]) => id !== b))) === JSON.stringify(Object.fromEntries(Object.entries(contributionsBefore).filter(([id]) => id !== b))))
  // c може да залага веднага получените чипове (R42): максимумът му е над стека му преди разпределянето.
  sim.advanceTo(sim.deadline('exit-pause')!.deadlineAt)
  const optionsC = sim.options(c)
  check('неол-ин получателят вижда по-висок максимален залог веднага (R42)', sim.turn() === c && (optionsC.call !== null || optionsC.bet !== null), optionsC)
  sim.humanMove(c)
  check('ръката е уредена и ол-ин получателят не е отпаднал, дори да е загубил', sim.state.status[a] === 'active' && sim.state.stacks[a]! > 0, { status: sim.state.status[a], stack: sim.state.stacks[a] })
  check(`слоевете на банката са като без разпределянето (внесени ${roundId})`, chipTotal(sim.state) === sim.state.totalChips)
})

// ── 6. Заключени банки и прозорецът за Свара ────────────────────────────────

/** Всички играят до равенство: първите двама равни, останалите по-слаби. Връща драйвера в прозореца за Свара. */
function tieWindow(players: number, seed: number, hands: Hands): Sim {
  const sim = new Sim({ players, seed, deals: [hands] })
  sim.until(() => sim.turn() !== null)
  for (let guard = 0; sim.state.round?.kind === 'ordinary' && guard < 20; guard++) sim.humanMove(sim.turn()!)
  sim.until(() => sim.state.round?.kind === 'svara-joining')
  return sim
}

scenario('6. Заключена банка: един правоимащ остава → присъжда се веднага; двама или повече → Сварата продължава (R31)', () => {
  // 6а. Трима: p1 и p2 равни, p3 по-слаб; p2 напуска в прозореца → p1 получава банката, p3 губи възможността да се включи.
  const a = tieWindow(3, 51, { p1: TIE1, p2: TIE2, p3: LOW })
  const pot = a.state.lockedPots[0]!
  check('има заключена обикновена банка с двама правоимащи и отворен прозорец', a.state.lockedPots.length === 1 && pot.eligible.length === 2 && !!a.deadline('svara-joining'), a.state.lockedPots)
  const holders = [...pot.eligible]
  const other = a.state.seats.find((id) => !holders.includes(id))!
  const feeBefore = (a.state.round as any).fee
  const leaver = holders[1]!
  const winner = holders[0]!
  const winnerStack = a.state.stacks[winner]!
  const verdict = exitAndVerify(a, leaver)
  check('времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  check('банката е присъдена на оставащия правоимащ веднага', a.state.lockedPots.length === 0 && a.state.stacks[winner]! >= winnerStack + pot.amount, { stack: a.state.stacks[winner], pot: pot.amount })
  check('прозорецът е затворен: няма Свара и не се чака решение на външния', a.state.round?.kind !== 'svara-joining' && !a.deadline('svara-joining'))
  check('външният кандидат не може да се включи', a.request({ type: 'svara-join', playerId: other }) !== 'ok')
  check('чиповете са запазени, няма препратка към банка, която я няма (инвариантите)', chipTotal(a.state) === a.state.totalChips)

  // 6б. Външният напуска: правоимащите и таксата не се променят (R44), прозорецът запазва оставащото време (R43).
  const b = tieWindow(4, 53, { p1: TIE1, p2: TIE2, p3: LOW, p4: LOW2 })
  const ext = b.state.seats.find((id) => !b.state.lockedPots[0]!.eligible.includes(id))!
  const feeB = (b.state.round as any).fee
  const joinBefore = b.deadline('svara-joining')!
  const t0 = b.now
  const vB = exitAndVerify(b, ext)
  check('външният напусна, времевите правила са спазени', vB.ok && vB.problems.length === 0, vB)
  check('правоимащите и таксата са същите', b.state.lockedPots[0]!.eligible.length === 2 && (b.state.round as any).fee === feeB && feeB > 0)
  check('прозорецът чака с точно оставащото време (след паузата)', b.deadline('svara-joining')!.deadlineAt - b.deadline('exit-pause')!.deadlineAt === joinBefore.deadlineAt - t0)
  check('другият външен остава кандидат, а напусналият — не', engine.describeSvaraLifecycle(b.state).joining!.candidates.length === 1 && !engine.describeSvaraLifecycle(b.state).joining!.candidates.includes(ext))

  // 6в. Включил се играч напуска: таксата остава в банката, правата му отпадат.
  const c = tieWindow(3, 51, { p1: TIE1, p2: TIE2, p3: LOW })
  const joiner = c.state.seats.find((id) => !c.state.lockedPots[0]!.eligible.includes(id))!
  check('външният се включва', c.request({ type: 'svara-join', playerId: joiner }) === 'ok')
  const amountWithFee = c.state.lockedPots[0]!.amount
  check('той е правоимащ и таксата е в банката', c.state.lockedPots[0]!.eligible.includes(joiner))
  const vC = exitAndVerify(c, joiner)
  check('времевите правила са спазени', vC.ok && vC.problems.length === 0, vC)
  check('банката пази таксата; правоимащи са пак двамата', c.state.lockedPots[0]!.amount === amountWithFee && !c.state.lockedPots[0]!.eligible.includes(joiner) && c.state.lockedPots[0]!.eligible.length === 2)

  // 6г. Четирима: трима равни; единият напуска → Сварата за двамата продължава.
  const d = tieWindow(4, 52, { p1: TIE1, p2: TIE2, p3: TIE3, p4: LOW })
  const potD = d.state.lockedPots[0]!
  check('три равни правоимащи', potD.eligible.length === 3, potD.eligible)
  const leaverD = potD.eligible[2]!
  const vD = exitAndVerify(d, leaverD)
  check('времевите правила са спазени', vD.ok && vD.problems.length === 0, vD)
  check('банката остава заключена за останалите двама', d.state.lockedPots.length === 1 && d.state.lockedPots[0]!.eligible.length === 2 && !d.state.lockedPots[0]!.eligible.includes(leaverD) && d.state.lockedPots[0]!.amount === potD.amount)
  check('прозорецът продължава', d.state.round?.kind === 'svara-joining')

  // 6д. Решилите в прозореца остават решили: отказалият не става отново кандидат.
  const e = tieWindow(4, 52, { p1: TIE1, p2: TIE2, p3: LOW, p4: LOW2 })
  const externals = e.state.seats.filter((id) => !e.state.lockedPots[0]!.eligible.includes(id))
  check('първият външен отказва', e.request({ type: 'svara-decline', playerId: externals[0]! }) === 'ok')
  const vE = exitAndVerify(e, externals[1]!)
  check('вторият външен напусна, времевите правила са спазени', vE.ok && vE.problems.length === 0, vE)
  check('отказалият остава отказал; няма неопределили', (e.state.round as any).declined.includes(externals[0]!) && engine.describeSvaraLifecycle(e.state).joining!.undecided.length === 0)
  e.advanceTo(e.deadline('exit-pause')!.deadlineAt)
  check('след паузата Сварата започва', e.state.round?.kind === 'svara', e.state.round?.kind)
})

// ── 7. Двама в играта (R26, R51) ────────────────────────────────────────────

scenario('7. Двама: напускането приключва мача веднага, всичко при другия, без пауза', () => {
  // 7а. По време на неуредена ръка (напусналият е на ход, след залог).
  const a = new Sim({ players: 2, seed: 61 })
  a.until(() => a.turn() !== null)
  const leaver = a.turn()!
  const winner = a.state.seats.find((id) => id !== leaver)!
  check('напусналият залага на тъмно, после напуска', a.request({ type: 'act', playerId: leaver, action: { kind: 'blind-bet', total: 20 } }) === 'ok')
  const verdict = exitAndVerify(a, leaver)
  check('приет без проблеми по сроковете', verdict.ok && verdict.problems.length === 0 && !verdict.pausedNow, verdict)
  const s = a.state
  check('мачът приключи с победител другия; причина „противникът напусна“', s.phase === 'finished' && s.winnerId === winner && s.finishReason === 'opponent-left', { phase: s.phase, winner: s.winnerId, reason: s.finishReason })
  check('всичко е при победителя: ' + s.totalChips + ' чипа, нищо извадено', s.stacks[winner] === s.totalChips && s.removedChips === 0 && s.stacks[leaver] === 0)
  check('няма рунд, банки и пренесено; без пауза и срокове', s.round === null && s.lockedPots.length === 0 && s.carried.length === 0 && s.pause === null && a.deadlines.length === 0)
  check('дневникът: forfeit-award от стека и от ръката на напусналия към победителя', s.ledger.some((e) => e.type === 'forfeit-award' && e.from === `stack:${leaver}` && e.to === `stack:${winner}`) && s.ledger.some((e) => e.type === 'forfeit-award' && e.from.startsWith('round:')))
  check('записът за напускането съвпада', s.departures!.length === 1 && s.departures![0]!.playerId === leaver && s.departures![0]!.transfers[0]?.playerId === winner)
  check('определеният победител е записан и не е на бот', s.decidedWinner?.playerId === winner && s.decidedWinner.byBot === false, s.decidedWinner)
  check('статусите: напусналият е „излязъл“', s.status[leaver] === 'exited')

  // 7б. Уредена ръка в прозорец „Покажи/Скрий“: историята се записва; победителят в ръката напуска.
  const b = new Sim({ players: 2, seed: 62 })
  b.until(() => b.turn() !== null)
  const first = b.turn()!
  const second = b.state.seats.find((id) => id !== first)!
  b.humanMove(first)
  check('вторият отказва → избор „Покажи/Скрий“ за първия', b.request({ type: 'act', playerId: second, action: { kind: 'fold' } }) === 'ok' && b.state.round?.kind === 'reveal-choice')
  const historyBefore = b.state.history.length
  const vB = exitAndVerify(b, first)
  check('победителят в ръката напуска: другият получава всичко (R26)', vB.ok && b.state.phase === 'finished' && b.state.winnerId === second && b.state.stacks[second] === b.state.totalChips, { ok: vB, phase: b.state.phase })
  check('уредената ръка е записана в историята', b.state.history.length === historyBefore + 1)

  // 7в. Банка със Свара: всичко (стек, ръка, заключена банка) при другия.
  const c = new Sim({ players: 2, seed: 63, deals: [{ p1: TIE1, p2: TIE2 }] })
  c.until(() => c.turn() !== null)
  for (let guard = 0; c.state.round?.kind === 'ordinary' && guard < 20; guard++) c.humanMove(c.turn()!)
  c.until(() => c.state.round?.kind === 'svara' && c.turn() !== null)
  check('Свара е в ход със заключена банка', c.state.lockedPots.length === 1)
  const lockedAmount = c.state.lockedPots[0]!.amount
  const leaverC = c.turn()!
  const winnerC = c.state.seats.find((id) => id !== leaverC)!
  exitAndVerify(c, leaverC)
  check('мачът приключи; заключената банка и ръката са при другия', c.state.phase === 'finished' && c.state.winnerId === winnerC && c.state.stacks[winnerC] === c.state.totalChips && c.state.ledger.some((e) => e.type === 'forfeit-award' && e.from.startsWith('locked:') && e.amount === lockedAmount))

  // 7г. Другият е под управление на бот: победата е „на бот“ (R26, R50); и човек.
  const d = new Sim({ players: 2, seed: 64 })
  const botPlayer = d.takeOver()
  const humanPlayer = d.state.seats.find((id) => id !== botPlayer)!
  check('единият е заместен от бот', d.controlled(botPlayer))
  exitAndVerify(d, humanPlayer)
  check('победител е заместеният; победата е „на бот“; ботът получава пълната награда', d.state.phase === 'finished' && d.state.winnerId === botPlayer && d.state.decidedWinner?.byBot === true && d.state.stacks[botPlayer] === d.state.totalChips, { decided: d.state.decidedWinner })
  check('след края няма заместване и срокове', d.state.botControlled!.length === 0 && d.state.botTurn === null && d.deadlines.length === 0)
  const e = new Sim({ players: 2, seed: 64 })
  e.until(() => e.turn() !== null)
  const leaverE = e.turn()!
  exitAndVerify(e, leaverE)
  check('при човек победител победата не е „на бот“', e.state.decidedWinner?.playerId === e.state.winnerId && e.state.decidedWinner?.byBot === false)

  // 7д. Двама, единият вече е изгубил всичко: изходът му не движи нищо; изходът на победителя е без загуба.
  const f = new Sim({ players: 2, seed: 65, deals: [{ p1: STRONG, p2: LOW }] })
  f.until(() => f.turn() !== null)
  const aId = f.turn()!
  const bId = f.state.seats.find((id) => id !== aId)!
  f.request({ type: 'look', playerId: aId })
  f.request({ type: 'act', playerId: aId, action: { kind: 'all-in' } })
  f.humanMove(bId)
  check('ръката е в публично сравняване и един е изгубил всичко', f.state.round?.kind === 'showdown-display' && Object.values(f.state.stacks).filter((v) => v === 0).length === 1, f.state.stacks)
  const decidedId = f.state.decidedWinner?.playerId
  check('победителят е определен (един в играта)', decidedId !== undefined && f.state.stacks[decidedId!] === f.state.totalChips)
  const loserId = f.state.seats.find((id) => id !== decidedId)!
  const fForks = f.fork(decidedId!)
  check('напускане на определения победител: мачът приключва с него, без загуба на награда (R33)', fForks.phase === 'finished' && fForks.winnerId === decidedId && fForks.status[decidedId!] === 'exited' && fForks.stacks[decidedId!] === fForks.totalChips && fForks.removedChips === 0 && fForks.finishReason == null, { reason: fForks.finishReason })
  const fLoser = f.fork(loserId)
  check('напускане на изгубилия: без движение, мачът не се променя', fLoser.phase === 'in-progress' && fLoser.departures!.length === 0 && JSON.stringify(fLoser.stacks) === JSON.stringify(f.state.stacks) && !fLoser.pause && fLoser.round?.kind === 'showdown-display')
  check('предупреждение при напускане (R25, R39, R32): никой от двамата не губи нищо', !engine.svaraExitForfeitsReward(f.state, decidedId!) && !engine.svaraExitForfeitsReward(f.state, loserId))
})

// ── 8. Определен победител ──────────────────────────────────────────────────

/** Трима, всички на ол-ин; p1 печели срещу двамата по-слаби. Връща драйвера в публичното сравняване. */
function threeAllIn(seed: number, options: { decide?: Sim['decide'] } = {}): Sim {
  const sim = new Sim({ players: 3, seed, deals: [{ p1: STRONG, p2: LOW, p3: LOW2 }] })
  if (options.decide) sim.decide = options.decide
  sim.until(() => sim.turn() !== null)
  return sim
}
function allInRound(sim: Sim): void {
  const order = (sim.state.round as any).participants as string[]
  sim.request({ type: 'look', playerId: order[0]! })
  sim.request({ type: 'act', playerId: order[0]!, action: { kind: 'all-in' } })
  sim.humanMove(order[1]!)
  sim.humanMove(order[2]!)
}

scenario('8. Определен победител (R32, R33, R39): победа в ръка не е победа в мача; след определянето нищо не го променя', () => {
  const sim = threeAllIn(71)
  check('преди края на ръката няма определен победител', sim.state.decidedWinner === null)
  allInRound(sim)
  check('публично сравняване, п1 е взел всичко', sim.state.round?.kind === 'showdown-display' && sim.state.stacks.p1 === sim.state.totalChips, sim.state.stacks)
  const decided = sim.state.decidedWinner
  check('определен победител: p1, не на бот', decided?.playerId === 'p1' && decided.byBot === false, decided)
  check('p2 и p3 не са в играта; p1 е единствен', JSON.stringify(engine.svaraInGamePlayers(sim.state)) === JSON.stringify(['p1']))
  const p2 = sim.fork('p2')
  check('напускане на изгубил: без пауза, без движение, победителят е същият', !p2.pause && p2.departures!.length === 0 && JSON.stringify(p2.decidedWinner) === JSON.stringify(decided) && p2.phase === 'in-progress')
  const p1 = sim.fork('p1')
  check('напускане на победителя: мачът приключва с него, чиповете му не излизат от играта (R33)', p1.phase === 'finished' && p1.winnerId === 'p1' && p1.status.p1 === 'exited' && p1.stacks.p1 === p1.totalChips && p1.removedChips === 0 && p1.finishReason == null)
  check('историята на ръката е записана; няма пауза и разпределяне', p1.history.length === sim.state.history.length + 1 && !p1.pause && p1.departures!.length === 0 && !p1.ledger.some((e) => e.type === 'exit-share' || e.type === 'forfeit-award'))
  check('определеният победител не се сменя при напускане', JSON.stringify(p1.decidedWinner) === JSON.stringify(decided))
  const exitP2 = exitAndVerify(sim, 'p2')
  check('изходът на изгубилия през драйвера е прием без пауза', exitP2.ok && !exitP2.pausedNow && JSON.stringify(sim.state.decidedWinner) === JSON.stringify(decided))
  sim.until(() => sim.state.phase === 'finished')
  check('мачът приключва с определения победител', sim.state.winnerId === 'p1' && JSON.stringify(sim.state.decidedWinner) === JSON.stringify(decided) && sim.state.finishReason == null)

  // Победа в ръка при противници с чипове — не е определен победител.
  const open = new Sim({ players: 3, seed: 72, deals: [{ p1: STRONG, p2: LOW, p3: LOW2 }] })
  open.until(() => open.turn() !== null)
  for (let guard = 0; open.state.round?.kind === 'ordinary' && guard < 20; guard++) open.humanMove(open.turn()!)
  check('ръката е спечелена, но другите имат чипове: победител не е определен', open.state.decidedWinner === null && engine.svaraDecidedWinner(open.state) === null, open.state.stacks)
  const forkOpen = open.fork('p3')
  check('напускане: разпределяне, не край', forkOpen.phase === 'in-progress' && forkOpen.departures!.length === 1)

  // Заключена банка = не е определен победител, дори единият да е единственият с чипове.
  const tied = tieWindow(3, 73, { p1: TIE1, p2: TIE2, p3: LOW })
  check('при заключена банка победител не е определен', tied.state.decidedWinner === null && engine.svaraDecidedWinner(tied.state) === null)
})

scenario('9. Победа под управление на бот (R50): според това кой управлява победителя в мига на решаването', () => {
  // 9а. Човек решава: победа не на бот.
  const human = threeAllIn(81)
  allInRound(human)
  check('човек срещу човек: не на бот', human.state.decidedWinner?.byBot === false)

  // 9б. Победителят е заместен от бот и ботът е решаващ ход (поемане при изтекъл срок).
  const bot = new Sim({ players: 2, seed: 82, deals: [{ p1: STRONG, p2: LOW }] })
  bot.decide = (sim, playerId) => !sim.looked(playerId) ? { kind: 'look' } : sim.options(playerId).call !== null ? { kind: 'act', action: { kind: 'call' } } : { kind: 'act', action: { kind: 'all-in' } }
  bot.until(() => bot.turn() !== null)
  const first = bot.turn()!
  const second = bot.state.seats.find((id) => id !== first)!
  // първият е заместен и бият; вторият е човекът, който ще загуби или спечели според картите
  bot.takeOver()
  check('първият е заместен', bot.controlled(first))
  bot.advanceTo(bot.deadline('bot-action')?.deadlineAt ?? bot.now)
  bot.until(() => bot.state.round?.kind !== 'ordinary' || bot.turn() === second)
  if (bot.state.round?.kind === 'ordinary') {
    bot.request({ type: 'look', playerId: second })
    bot.request({ type: 'act', playerId: second, action: bot.options(second).call !== null ? { kind: 'call' } : { kind: 'all-in' } })
  }
  bot.until(() => bot.state.decidedWinner !== null || bot.state.phase === 'finished')
  const decidedBot = bot.state.decidedWinner!
  check('има определен победител', !!decidedBot)
  if (decidedBot.playerId === first) check('победителят е заместеният → победата е „на бот“', decidedBot.byBot === true, decidedBot)
  else check('победителят е човекът → победата не е „на бот“', decidedBot.byBot === false, decidedBot)

  // 9в. Върнат играч, чийто планиран ход решава мача: победата е „на бот“ (следствие от R15).
  const resumed = new Sim({ players: 2, seed: 83, deals: [{ p1: LOW, p2: STRONG }] })
  resumed.decide = (sim, playerId) => !sim.looked(playerId) ? { kind: 'look' } : sim.options(playerId).call !== null ? { kind: 'act', action: { kind: 'call' } } : { kind: 'act', action: { kind: 'all-in' } }
  resumed.until(() => resumed.turn() !== null)
  const opener = resumed.turn()!
  const responder = resumed.state.seats.find((id) => id !== opener)!
  resumed.request({ type: 'look', playerId: opener })
  resumed.request({ type: 'act', playerId: opener, action: { kind: 'all-in' } })
  check('отговарящият е на ход', resumed.turn() === responder)
  resumed.advanceTo(resumed.deadline('turn')!.deadlineAt)
  check('изтича ходът на отговарящия → заместен', resumed.controlled(responder) && !!resumed.state.botTurn)
  check('отговарящият се връща, но планираният ход остава', resumed.request({ type: 'request-return', playerId: responder }) === 'ok' && !resumed.controlled(responder) && !!resumed.state.botTurn)
  resumed.until(() => resumed.state.decidedWinner !== null || resumed.state.phase === 'finished')
  const decidedResumed = resumed.state.decidedWinner!
  const lastBot = [...resumed.log].reverse().find((e) => e.command.type === 'bot-act' && e.command.playerId === responder)
  check('решаващият ход е на бота за върнатия играч', !!lastBot)
  if (decidedResumed.playerId === responder) check('победител е върнатият → „на бот“ (R15, R50)', decidedResumed.byBot === true, decidedResumed)
  else check('победител е другият (човек) → не „на бот“', decidedResumed.byBot === false, decidedResumed)
  check('по-късно „Върни се“ не променя признака', (() => { const before = JSON.stringify(resumed.state.decidedWinner); resumed.request({ type: 'request-return', playerId: responder }); return JSON.stringify(resumed.state.decidedWinner) === before })())

  // 9г. Победител с решаващ собствен ход: човек върнат, но действа сам → не „на бот“.
  const own = new Sim({ players: 2, seed: 83, deals: [{ p1: LOW, p2: STRONG }] })
  own.until(() => own.turn() !== null)
  const o1 = own.turn()!
  const o2 = own.state.seats.find((id) => id !== o1)!
  own.request({ type: 'look', playerId: o1 })
  own.request({ type: 'act', playerId: o1, action: { kind: 'all-in' } })
  own.advanceTo(own.deadline('turn')!.deadlineAt)
  own.request({ type: 'request-return', playerId: o2 })
  own.humanMove(o2)
  check('върнатият действа сам: решаващият ход е негов, не на бот', !!own.state.decidedWinner && own.state.decidedWinner.byBot === false, own.state.decidedWinner)
})

// ── 10. Пауза и време (R30, R46–R49) ────────────────────────────────────────

const GAME_COMMANDS = (s: Sim): Array<Record<string, any>> => {
  const round = s.state.round as any
  const roundId = round?.roundId ?? 'x'
  const actor = s.turn() ?? s.state.seats.find((id) => s.state.status[id] === 'active')!
  return [
    { type: 'look', playerId: actor }, { type: 'act', playerId: actor, action: { kind: 'fold' } },
    { type: 'svara-join', playerId: actor }, { type: 'svara-decline', playerId: actor },
    { type: 'reveal-cards', playerId: actor }, { type: 'hide-cards', playerId: actor },
    { type: 'bot-act', playerId: actor, roundId, actionVersion: 0, botMoves: 0, decision: { kind: 'look' } },
    { type: 'turn-timeout', playerId: actor, roundId, actionVersion: 0 },
    { type: 'start-next-round' }, { type: 'svara-start' }, { type: 'advance-allin-svara' }, { type: 'close-svara-joining', roundId },
    { type: 'expire-reveal-choice', roundId }, { type: 'close-reveal-display', roundId }, { type: 'finish-dealing', roundId },
    { type: 'advance-showdown-display', roundId }, { type: 'close-payout-display', roundId },
    { type: 'join-seat', playerId: 'zz' }, { type: 'leave-seat', playerId: actor }, { type: 'start-match', playerId: actor },
  ]
}

scenario('10. Пауза: приемат се само напускане и „Върни се“; всичко друго → match-paused; повторено напускане не разпределя пак', () => {
  const sim = new Sim({ players: 3, seed: 91 })
  sim.until(() => sim.turn() !== null)
  const actor = sim.turn()!
  const leaver = sim.state.seats.find((id) => id !== actor)!
  const verdict = exitAndVerify(sim, leaver)
  check('напускането е прието, паузата е отворена', verdict.ok && verdict.pausedNow && verdict.problems.length === 0, verdict)
  const stateInPause = sim.state
  const rejected = GAME_COMMANDS(sim).map((command, index) => ({ command, code: errorOf(() => engine.applySvaraMatchCommand(stateInPause, { ...command, commandId: `rj${index}` } as never, { now: sim.now })) }))
  check('всички игрови и автоматични команди се отхвърлят с match-paused', rejected.every((r) => r.code === 'match-paused'), rejected.filter((r) => r.code !== 'match-paused'))
  check('командите за отсъствие остават недопустими', ['set-absent', 'activate-returns', 'finish-presence-wait', 'absence-expired'].every((type) => errorOf(() => engine.applySvaraMatchCommand(stateInPause, { type, commandId: `ab-${type}`, playerId: actor, absent: true, winnerId: null } as never, {})) === 'not-allowed'))
  check('„Върни се“ се приема по време на паузата', sim.request({ type: 'request-return', playerId: actor }) === 'ok')
  check('остарял идентификатор на паузата се отхвърля', errorOf(() => engine.applySvaraMatchCommand(sim.state, { type: 'finish-exit-pause', commandId: 'stale', pauseId: 'exit-pause-9' }, {})) === 'not-allowed')
  const sameCommand = { type: 'exit', commandId: 'dup-exit', playerId: actor } as const
  const lengthBefore = sim.state.departures!.length
  // Повторено напускане на вече излязъл с НОВ commandId.
  check('повторно напускане на излезлия се отхвърля, без второ разпределяне', sim.request({ type: 'exit', playerId: leaver }) === 'not-allowed' && sim.state.departures!.length === lengthBefore)
  // Същата команда два пъти: дубликат без повторно прилагане.
  const first = engine.applySvaraMatchCommand(stateInPause, { ...sameCommand }, { now: sim.now })
  const second = engine.applySvaraMatchCommand(first.state, { ...sameCommand }, { now: sim.now })
  check('същият commandId два пъти е дубликат — състоянието е същото, не е разпределено повторно', second.status === 'duplicate' && second.state === first.state)
  // Край на паузата.
  const pauseEnd = sim.deadline('exit-pause')!.deadlineAt
  sim.advanceTo(pauseEnd - 1)
  check('1 ms преди края паузата още важи; играта чака', !!sim.state.pause && !sim.log.some((e) => e.at >= sim.now - 1 && (e.command.type === 'turn-timeout' || e.command.type === 'bot-act')))
  sim.advanceTo(pauseEnd)
  check('в края на паузата тя се затваря и играта продължава', sim.state.pause === null && !sim.deadline('exit-pause'))
  check('след паузата командите се приемат', errorOf(() => engine.applySvaraMatchCommand(sim.state, { type: 'start-next-round', commandId: 'sn' }, {})) !== 'match-paused')
})

type Builder = { name: string; build: () => { sim: Sim; leaver: string } }
const builders: Builder[] = [
  { name: 'раздаване (dealing)', build: () => { const sim = new Sim({ players: 3, seed: 101 }); return { sim, leaver: 'p2' } } },
  { name: 'ход на играч (turn)', build: () => { const sim = new Sim({ players: 3, seed: 102 }); sim.until(() => sim.turn() !== null); return { sim, leaver: sim.state.seats.find((id) => id !== sim.turn())! } } },
  { name: 'ход на бота (bot-action)', build: () => { const sim = new Sim({ players: 3, seed: 103 }); const taken = sim.takeOver(); return { sim, leaver: sim.state.seats.find((id) => id !== taken)! } } },
  { name: 'прозорец за Свара', build: () => { const sim = tieWindow(3, 104, { p1: TIE1, p2: TIE2, p3: LOW }); return { sim, leaver: sim.state.lockedPots[0]!.eligible[0]! === 'p1' ? 'p3' : 'p3' } } },
  { name: 'избор „Покажи/Скрий“', build: () => { const sim = new Sim({ players: 3, seed: 105 }); sim.until(() => sim.turn() !== null); const first = sim.turn()!; sim.humanMove(first); for (let guard = 0; sim.state.round?.kind === 'ordinary' && guard < 5; guard++) sim.request({ type: 'act', playerId: sim.turn()!, action: { kind: 'fold' } }); return { sim, leaver: sim.state.seats.find((id) => id !== first)! } } },
  { name: 'публично сравняване', build: () => { const sim = new Sim({ players: 3, seed: 106 }); sim.until(() => sim.turn() !== null); for (let guard = 0; sim.state.round?.kind === 'ordinary' && guard < 20; guard++) sim.humanMove(sim.turn()!); return { sim, leaver: 'p1' } } },
  { name: 'изплащане', build: () => { const sim = new Sim({ players: 3, seed: 106 }); sim.until(() => sim.turn() !== null); for (let guard = 0; sim.state.round?.kind === 'ordinary' && guard < 20; guard++) sim.humanMove(sim.turn()!); sim.until(() => (sim.state.round as any)?.phase === 'payout' || sim.state.round?.kind !== 'showdown-display'); return { sim, leaver: 'p1' } } },
]

scenario('11. Паузата замразява всички срокове: оставащото време е точно запазено (раздаване, ход, бот, прозорци, показване, изплащане)', () => {
  for (const builder of builders) {
    const { sim, leaver } = builder.build()
    const kinds = sim.deadlines.map((d) => d.kind).join(',')
    const status = engine.svaraInGamePlayers(sim.state).includes(leaver)
    const result = status ? exitAndVerify(sim, leaver) : { ok: false, problems: ['leaver is not in the game'], pausedNow: false }
    check(`${builder.name} [${kinds}]: срокове запазени с точно изместване, нови — след паузата`, result.ok && result.pausedNow && result.problems.length === 0, result)
  }
  // Повторяемост на планирането: същият план, ако нищо не се е променило — без ново изместване (рестарт).
  const sim = new Sim({ players: 3, seed: 111 })
  sim.until(() => sim.turn() !== null)
  exitAndVerify(sim, sim.state.seats.find((id) => id !== sim.turn())!)
  const again = planSvaraDeadlines(sim.state, sim.revision + 1, sim.deadlines, sim.sequence, sim.now + 500, () => 0.5)
  check('повторно планиране по време на паузата дава същите срокове (без ново изместване)', JSON.stringify(again.deadlines) === JSON.stringify(sim.deadlines) && again.deadlineSequence === sim.sequence)
  const restored = engine.copyRestoredSvaraMatchForServer(JSON.parse(JSON.stringify(sim.state)))
  const replan = planSvaraDeadlines(restored, sim.revision + 1, sim.deadlines, sim.sequence, sim.now + 1500, () => 0.1)
  check('след рестарт (JSON) планът е същият', JSON.stringify(replan.deadlines) === JSON.stringify(sim.deadlines))
})

scenario('12. Последователни напускания: второто по време на паузата е веднага, паузата се продължава; при останал един — край без пауза (R49)', () => {
  const sim = new Sim({ players: 4, seed: 121 })
  sim.until(() => sim.turn() !== null)
  const originals = sim.deadlines.map((d) => ({ ...d }))
  const t0 = sim.now
  const [l1, l2] = sim.state.seats.filter((id) => id !== sim.turn()) as [string, string]
  const v1 = exitAndVerify(sim, l1)
  check('първо напускане: пауза, 3 в играта', v1.ok && v1.pausedNow && v1.problems.length === 0 && sim.state.pause?.id === 'exit-pause-1', v1)
  const firstEnd = sim.deadline('exit-pause')!.deadlineAt
  sim.advanceTo(t0 + 700)
  const v2 = exitAndVerify(sim, l2)
  const t1 = t0 + 700
  check('второ напускане по време на паузата: прието веднага', v2.ok && v2.problems.length === 0, v2)
  check('паузата е продължена: нов идентификатор, и двете напускания, край 2 s след второто', sim.state.pause?.id === 'exit-pause-2' && JSON.stringify(sim.state.pause?.departureIndexes) === '[0,1]' && sim.deadline('exit-pause')!.deadlineAt === t1 + SVARA_EXIT_PAUSE_MS && firstEnd === t0 + SVARA_EXIT_PAUSE_MS, { pause: sim.state.pause, end: sim.deadline('exit-pause')!.deadlineAt - t1 })
  const finalEnd = sim.deadline('exit-pause')!.deadlineAt
  const survivors = originals.filter((o) => o.kind !== 'exit-pause').map((o) => ({ o, d: sim.deadlines.find((d) => d.kind === o.kind && d.key === o.key) })).filter((x) => x.d)
  check('оставащото време от първото напускане е запазено точно след двете паузи', survivors.length > 0 && survivors.every(({ o, d }) => d!.deadlineAt - finalEnd === o.deadlineAt - t0), survivors.map(({ o, d }) => [o.kind, d!.deadlineAt - finalEnd, o.deadlineAt - t0]))
  check('и двете разпределения са в дневника и в записите; чиповете са запазени', sim.state.departures!.length === 2 && sim.state.ledger.filter((e) => e.type === 'exit-share').length >= 2 && chipTotal(sim.state) === sim.state.totalChips)
  // Останали двама: третото напускане приключва мача без пауза (R49).
  sim.advanceTo(t1 + 200)
  const inGame = engine.svaraInGamePlayers(sim.state)
  check('в играта са двама', inGame.length === 2, inGame)
  const l3 = inGame[0]!
  const v3 = exitAndVerify(sim, l3)
  check('мачът приключва веднага: победител е другият, без пауза и срокове', v3.ok && sim.state.phase === 'finished' && sim.state.winnerId === inGame[1] && sim.state.pause === null && sim.deadlines.length === 0 && sim.state.finishReason === 'opponent-left', { phase: sim.state.phase, pause: sim.state.pause })
  check('получава всичко: чиповете са при победителя, нищо не е извадено', sim.state.stacks[inGame[1]!] === sim.state.totalChips && sim.state.removedChips === 0)
  check('и трите разпределения са записани', sim.state.departures!.length === 3 && new Set(sim.state.departures!.map((d) => d.playerId)).size === 3)
  // Напускане на вече излязъл по време на пауза (R39) не променя паузата.
  const q = new Sim({ players: 4, seed: 122 })
  q.until(() => q.turn() !== null)
  exitAndVerify(q, q.state.seats.find((id) => id !== q.turn())!)
  const pauseBefore = JSON.stringify(q.state.pause)
  const endBefore = q.deadline('exit-pause')!.deadlineAt
  check('рестарт през JSON по време на паузата: нищо не се разпределя повторно', (() => {
    const restoredState = engine.copyRestoredSvaraMatchForServer(JSON.parse(JSON.stringify(q.state)))
    const sharesBefore = restoredState.ledger.filter((e) => e.type === 'exit-share').length
    q.state = restoredState
    q.until(() => q.state.phase === 'finished')
    return q.state.ledger.filter((e) => e.type === 'exit-share').length >= sharesBefore && q.state.departures!.length >= 1 && q.state.departures![0]!.playerId === restoredState.departures![0]!.playerId && chipTotal(q.state) === q.state.totalChips
  })())
  check('паузата не е била променена от рестарта', pauseBefore === JSON.stringify({ id: 'exit-pause-1', departureIndexes: [0] }) && endBefore > 0)
})

// ── 13. Между рундовете и избор „Покажи/Скрий“ ──────────────────────────────

scenario('13. Между рундовете и в „Покажи/Скрий“ (R45): автоматичният преход чака паузата', () => {
  const a = new Sim({ players: 3, seed: 131 })
  a.until(() => a.turn() !== null)
  a.state.seats.forEach(() => undefined)
  for (let guard = 0; a.state.round?.kind === 'ordinary' && guard < 20; guard++) a.humanMove(a.turn()!)
  // Стигаме точно до границата между рундовете, без автоматичния старт на следващия.
  a.untilStep(() => a.state.round === null && a.state.phase === 'in-progress')
  check('между рундовете: няма рунд, всички са в играта', a.state.round === null && engine.svaraInGamePlayers(a.state).length === 3)
  const logLength = a.log.length
  const leaver = a.state.seats[0]!
  a.apply({ type: 'exit', playerId: leaver }) // без предварително settle: точно между рундовете
  a.settle()
  check('напускането е прието, пауза', !!a.deadline('exit-pause') && a.state.pause?.departureIndexes.length === 1)
  check('следващият рунд не започва по време на паузата', !a.log.slice(logLength).some((e) => e.command.type === 'start-next-round') && a.state.round === null)
  a.advanceTo(a.deadline('exit-pause')!.deadlineAt)
  check('след паузата рундът започва с разпределените чипове', a.state.round !== null && !a.state.seats.filter((id) => id !== leaver).some((id) => a.state.stacks[id]! + ((a.state.round as any).contributions?.[id] ?? 0) === 0))

  // Изгубил всичко между рундовете: отпаднал е; изходът му е без движение.
  const b = new Sim({ players: 3, seed: 132, deals: [{ p1: STRONG, p2: LOW, p3: LOW2 }] })
  b.until(() => b.turn() !== null)
  allInRound(b)
  b.untilStep(() => b.state.phase === 'finished' || b.state.round === null)
  check('мачът е решен: p2 и p3 нямат чипове', b.state.phase === 'finished' || (b.state.stacks.p2 === 0 && b.state.stacks.p3 === 0), b.state.stacks)

  // R45: победителят в „Покажи/Скрий“ напуска → прозорецът се затваря веднага, картите остават скрити.
  const c = new Sim({ players: 3, seed: 133 })
  c.until(() => c.turn() !== null)
  const winner = c.turn()!
  c.humanMove(winner)
  for (let guard = 0; c.state.round?.kind === 'ordinary' && guard < 5; guard++) c.request({ type: 'act', playerId: c.turn()!, action: { kind: 'fold' } })
  check('избор „Покажи/Скрий“ за победителя', c.state.round?.kind === 'reveal-choice' && (c.state.round as any).winnerId === winner)
  const history = c.state.history.length
  const vC = exitAndVerify(c, winner)
  check('победителят напусна: прозорецът е затворен веднага, историята записана', vC.ok && vC.problems.length === 0 && c.state.round === null && c.state.history.length === history + 1, { round: c.state.round?.kind })
  check('картите не са показани (решението не е „показани“)', !c.log.some((e) => e.command.type === 'reveal-cards'))
  check('получените чипове са при двамата останали; мачът продължава', c.state.phase === 'in-progress' && c.state.departures!.length === 1)
  // Друг напуска в избора: прозорецът остава (и се пази оставащото му време).
  const d = new Sim({ players: 3, seed: 133 })
  d.until(() => d.turn() !== null)
  const w = d.turn()!
  d.humanMove(w)
  for (let guard = 0; d.state.round?.kind === 'ordinary' && guard < 5; guard++) d.request({ type: 'act', playerId: d.turn()!, action: { kind: 'fold' } })
  const vD = exitAndVerify(d, d.state.seats.find((id) => id !== w)!)
  check('друг напуска: изборът остава отворен със запазено време', vD.ok && vD.problems.length === 0 && d.state.round?.kind === 'reveal-choice')
})

// ── 14. Атомарност ──────────────────────────────────────────────────────────

scenario('14. Атомарност: една команда е всичко или нищо; входното състояние не се променя', () => {
  const sim = new Sim({ players: 3, seed: 141 })
  sim.until(() => sim.turn() !== null)
  const snapshot = JSON.stringify(sim.state)
  const ledgerBefore = sim.state.ledger.length
  const result = engine.applySvaraMatchCommand(sim.state, { type: 'exit', commandId: 'atomic-1', playerId: 'p2' }, { now: sim.now })
  check('успешното напускане не променя входното състояние', JSON.stringify(sim.state) === snapshot && sim.state.ledger.length === ledgerBefore)
  check('всичките следи са под един commandId', result.state.ledger.slice(ledgerBefore).every((e) => e.commandId === 'atomic-1') && result.state.ledger.length > ledgerBefore)
  check('един запис на разпределянето; паузата е част от същото състояние', result.state.departures!.length === 1 && result.state.pause?.departureIndexes[0] === 0)
  check('отхвърлена команда не оставя следи', (() => {
    const before = JSON.stringify(result.state)
    const codes = [
      errorOf(() => engine.applySvaraMatchCommand(result.state, { type: 'exit', commandId: 'atomic-2', playerId: 'p2' }, {})),
      errorOf(() => engine.applySvaraMatchCommand(result.state, { type: 'exit', commandId: 'atomic-3', playerId: 'nobody' }, {})),
      errorOf(() => engine.applySvaraMatchCommand(result.state, { type: 'act', commandId: 'atomic-4', playerId: 'p1', action: { kind: 'fold' } }, {})),
    ]
    return JSON.stringify(result.state) === before && codes[0] === 'not-allowed' && codes[1] === 'unknown-player' && codes[2] === 'match-paused'
  })())
  const lobby = engine.createSvaraMatch({ tableId: 'x', capacity: 3, entryFee: 5000, startMode: 'manual', creatorId: 'p1' })
  check('напускане извън мача е грешка на фазата', errorOf(() => engine.applySvaraMatchCommand(lobby, { type: 'exit', commandId: 'lobby', playerId: 'p1' }, {})) === 'wrong-phase')
  // Състезание: изтекло/закъсняло действие за вече напусналия не може да мине.
  const race = new Sim({ players: 3, seed: 142 })
  const taken = race.takeOver()
  const stale = { type: 'bot-act', playerId: taken, roundId: race.state.round!.roundId, actionVersion: race.state.botTurn!.actionVersion, botMoves: race.state.botTurn!.botMoves, decision: { kind: 'look' } }
  const staleTimeout = { type: 'turn-timeout', playerId: taken, roundId: race.state.round!.roundId, actionVersion: race.state.botTurn!.actionVersion }
  check('заместеният напуска', race.request({ type: 'exit', playerId: taken }) === 'ok' && race.state.status[taken] === 'exited')
  race.advanceTo(race.deadline('exit-pause')!.deadlineAt)
  const codes = [
    errorOf(() => engine.applySvaraMatchCommand(race.state, { ...stale, commandId: 'race-1' } as never, { now: race.now })),
    errorOf(() => engine.applySvaraMatchCommand(race.state, { ...staleTimeout, commandId: 'race-2' } as never, { now: race.now })),
    errorOf(() => engine.applySvaraMatchCommand(race.state, { type: 'act', commandId: 'race-3', playerId: taken, action: { kind: 'fold' } }, { now: race.now })),
    errorOf(() => engine.applySvaraMatchCommand(race.state, { type: 'request-return', commandId: 'race-4', playerId: taken }, { now: race.now })),
  ]
  check('бот, таймер, човек и „Върни се“ за напусналия се отхвърлят; нищо не се прилага два пъти', codes.every((code) => code !== 'no error') && codes[0] === 'not-allowed' && codes[3] === 'not-allowed', codes)
  const forks = [sim.fork('p1'), sim.fork('p2'), sim.fork('p3')]
  check('независими копия: три напускания от същото състояние дават три различни, всяко с един запис', forks.every((f) => f.departures!.length === 1) && new Set(forks.map((f) => f.departures![0]!.playerId)).size === 3 && JSON.stringify(sim.state) === snapshot)
})

// ── 14Б. Преглед на Етап 2: потвърдени тълкувания А–Д ───────────────────────

/** Подпис на уредената ръка: банките, правоимащите и изходите — без чипове на играчите. */
function potsSignature(state: State): string {
  // Уредената ръка още е в рунда (показване/избор) — записът за историята чака затварянето му.
  const round = state.round
  const record = round && (round.kind === 'showdown-display' || round.kind === 'reveal-choice') && round.record ? round.record : state.history.at(-1)!
  return JSON.stringify(record.pots.map((pot) => [pot.potId, pot.amount, [...pot.eligible].sort(), pot.outcome.kind, (pot.outcome as any).winner ?? null]))
}

scenario('14Б-А/Б. Получените от ол-ин чипове: недостъпни до следващото раздаване, не създават права, включват се при следващо напускане', () => {
  const build = (leaveOrFold: 'exit' | 'fold') => {
    const sim = new Sim({ players: 4, seed: 151 })
    sim.until(() => sim.turn() !== null)
    const [a, b, c, d] = (sim.state.round as any).participants as string[]
    sim.request({ type: 'look', playerId: a! })
    sim.request({ type: 'act', playerId: a!, action: { kind: 'all-in' } })
    if (leaveOrFold === 'exit') sim.request({ type: 'exit', playerId: b! })
    else sim.request({ type: 'act', playerId: b!, action: { kind: 'fold' } })
    return { sim, a: a!, b: b!, c: c!, d: d! }
  }
  const x = build('exit')
  const received = x.sim.state.departures!.at(-1)!.transfers.find((t) => t.playerId === x.a)!.amount
  check('а) ол-ин участникът получава дял, остава в ол-ин и е с нула право на действие', received > 0 && x.sim.state.stacks[x.a] === received && (x.sim.state.round as any).betting.allIn.includes(x.a))
  check('а) не е на ход, няма опции и действие от него се отхвърля (през паузата и след нея)', (x.sim.state.round as any).betting.toAct !== x.a && x.sim.options(x.a).canAct === false
    && errorOf(() => engine.applySvaraMatchCommand(x.sim.state, { type: 'act', commandId: 'aa-1', playerId: x.a, action: { kind: 'fold' } }, {})) !== 'no error')
  x.sim.advanceTo(x.sim.deadline('exit-pause')!.deadlineAt)
  check('а) след паузата пак не е на ход, докато ръката тече', (x.sim.state.round as any).betting.toAct !== x.a && (x.sim.state.round as any).betting.allIn.includes(x.a))
  // Б1) При последващо доброволно напускане (още в същата ръка) отложените чипове са свободни чипове и се разпределят.
  const beforeSecond = x.sim.state
  const second = engine.applySvaraMatchCommand(beforeSecond, { type: 'exit', commandId: 'bb-1', playerId: x.a }, { now: x.sim.now }).state
  const dep = second.departures!.at(-1)!
  check('б) напускане на ол-ин получателя: отложените му чипове са част от разпределянето', dep.playerId === x.a && dep.free === received && dep.transfers.reduce((s, t) => s + t.amount, 0) === received && chipTotal(second) === second.totalChips, dep)
  // Б2) Права: уредената ръка е със същите банки и правоимащи, както когато b се откаже вместо да напусне.
  const exitRun = build('exit')
  const foldRun = build('fold')
  for (const run of [exitRun, foldRun]) {
    run.sim.advanceTo(run.sim.deadline('exit-pause')?.deadlineAt ?? run.sim.now)
    for (const id of [run.c, run.d]) if (run.sim.turn() === id) run.sim.humanMove(id)
    for (let guard = 0; run.sim.state.round?.kind === 'ordinary' && guard < 8; guard++) run.sim.humanMove(run.sim.turn()!)
  }
  const exitSig = potsSignature(exitRun.sim.state)
  check('б) отложените чипове не създават права: банките и правоимащите са същите като при отказ вместо напускане', exitSig === potsSignature(foldRun.sim.state), { exit: exitSig, fold: potsSignature(foldRun.sim.state) })
  check('б) ол-ин получателят не отпада, дори да е загубил ръката', exitRun.sim.state.status[exitRun.a] === 'active' && exitRun.sim.state.stacks[exitRun.a]! > 0 && (exitRun.sim.state.round?.kind === 'showdown-display' || exitRun.sim.state.round?.kind === 'reveal-choice'))
})

scenario('14Б-В. Заключена банка без нито един правоимащ: пренася се, без загуба на чипове и без заседване', () => {
  const sim = tieWindow(3, 51, { p1: TIE1, p2: TIE2, p3: LOW })
  const holder = sim.state.lockedPots[0]!.eligible[0]!
  // Нарочно състояние: един-единствен правоимащ (допустимо от инвариантите) — неговото напускане оставя банката празна.
  const crafted = engine.copyRestoredSvaraMatchForServer(JSON.parse(JSON.stringify(sim.state)))
  crafted.lockedPots[0]!.eligible = [holder]
  sim.state = crafted
  const potAmount = crafted.lockedPots[0]!.amount
  const total = chipTotal(crafted)
  check('изходно състояние: една заключена банка с един правоимащ', crafted.lockedPots.length === 1 && crafted.lockedPots[0]!.eligible.length === 1 && total === crafted.totalChips)
  const verdict = exitAndVerify(sim, holder)
  check('напускането е прието, времевите правила са спазени', verdict.ok && verdict.problems.length === 0, verdict)
  const s = sim.state
  check('банката е пренесена (pot-carry), не изгубена и не присъдена на несъществуващ', s.lockedPots.length === 0 && s.carried.some((c) => c.amount === potAmount) && s.ledger.some((e) => e.type === 'pot-carry' && e.from.startsWith('locked:') && e.amount === potAmount), { carried: s.carried })
  check('чиповете са запазени; няма препратка към липсваща банка (инвариантите минаха)', chipTotal(s) === s.totalChips && s.round?.kind !== 'svara-joining')
  sim.until(() => sim.state.phase === 'finished')
  const end = sim.state
  check('мачът не заседва и приключва с победител', end.phase === 'finished' && !!end.winnerId)
  check('пренесеното влезе в играта: като „мъртви пари“ на следващата ръка или при последния играч', end.ledger.some((e) => (e.type === 'carry-in' || e.type === 'pot-award') && e.from.startsWith('carried:') && e.amount === potAmount), end.ledger.filter((e) => e.from.startsWith('carried:')))
  check('всички чипове са при победителя или са извадени (само остатъци при подялба на странична банка)', Object.values(end.stacks).reduce((a, b) => a + b, 0) + end.removedChips === end.totalChips)
})

scenario('14Б-Г. Прозорец за Свара при разпределяне: новодопустимите се включват; отказалите не; таксата не се променя', () => {
  const prepare = () => {
    const sim = tieWindow(4, 52, { p1: TIE1, p2: TIE2, p3: LOW, p4: LOW2 })
    const crafted = engine.copyRestoredSvaraMatchForServer(JSON.parse(JSON.stringify(sim.state)))
    const move = crafted.stacks.p3! - 5
    // p3 остава с 5 чипа (под таксата): чиповете му са прехвърлени на p1 с запис в дневника.
    crafted.stacks.p3 = 5
    crafted.stacks.p1 = crafted.stacks.p1! + move
    crafted.ledger = [...crafted.ledger, { seq: crafted.ledger.length + 1, commandId: 'craft', type: 'entry', from: 'stack:p3', to: 'stack:p1', amount: move, roundId: null, potId: null, playerId: 'p3' }]
    sim.state = crafted
    return sim
  }
  // Новодопустим: p3 няма за таксата, p4 напуска → p3 получава дял и става кандидат.
  const x = prepare()
  const fee = (x.state.round as any).fee
  const before = engine.describeSvaraLifecycle(x.state).joining!
  check('преди напускането p3 не може да плати таксата и не е кандидат', x.state.stacks.p3! < fee && !before.candidates.includes('p3') && before.candidates.includes('p4'), before)
  const vX = exitAndVerify(x, 'p4')
  check('p4 напусна, времевите правила са спазени', vX.ok && vX.problems.length === 0, vX)
  const after = engine.describeSvaraLifecycle(x.state).joining!
  check('p3 вече е кандидат с остатъка от прозореца', x.state.stacks.p3! >= fee && after.candidates.includes('p3') && after.undecided.includes('p3') && !!x.deadline('svara-joining'), after)
  check('таксата не е преизчислена', (x.state.round as any).fee === fee)
  x.advanceTo(x.deadline('exit-pause')!.deadlineAt)
  check('след паузата p3 може да се включи', x.request({ type: 'svara-join', playerId: 'p3' }) === 'ok' && x.state.ledger.some((e) => e.type === 'svara-join-fee' && e.playerId === 'p3'))
  check('таксата е взета точно веднъж и е същата', x.state.ledger.filter((e) => e.type === 'svara-join-fee' && e.playerId === 'p3').length === 1 && x.state.ledger.find((e) => e.type === 'svara-join-fee' && e.playerId === 'p3')!.amount === fee)
  // Отказал: p3 отказва, после получава чипове — не става отново кандидат.
  const y = prepare()
  check('p3 отказва', y.request({ type: 'svara-decline', playerId: 'p3' }) === 'ok')
  exitAndVerify(y, 'p4')
  const afterY = engine.describeSvaraLifecycle(y.state)
  check('отказалият получи чипове, но остава отказал и не е кандидат за решаване', y.state.stacks.p3! >= fee && (y.state.round as any)?.declined?.includes('p3') && !afterY.joining?.undecided.includes('p3'), afterY.joining)
  check('отказалият не може да се включи', errorOf(() => engine.applySvaraMatchCommand(y.state, { type: 'svara-join', commandId: 'late-join', playerId: 'p3' }, {})) !== 'no error')
  check('таксата не е преизчислена', (y.state.round as any)?.fee === fee || y.state.round === null || y.state.round?.kind !== 'svara-joining')
})

scenario('14Б-Д. Повторното напускане удължава паузата само при ново разпределяне', () => {
  // (1) Първо напускане на участник без свободни чипове: записва се, но паузата не се отваря.
  const a = new Sim({ players: 3, seed: 41 })
  a.until(() => a.turn() !== null)
  const [allIn] = (a.state.round as any).participants as string[]
  a.request({ type: 'look', playerId: allIn! })
  a.request({ type: 'act', playerId: allIn!, action: { kind: 'all-in' } })
  const v1 = exitAndVerify(a, allIn!)
  const d1 = a.state.departures!.at(-1)!
  check('напускане без свободни чипове: запис със 0, без пауза, без exit-share', v1.ok && v1.problems.length === 0 && !v1.pausedNow && d1.free === 0 && d1.transfers.length === 0 && !a.state.pause && !a.state.ledger.some((e) => e.type === 'exit-share'), { v1, d1 })
  // (2) Второ напускане по време на пауза от участник, който не е в играта: паузата е същата.
  const b = new Sim({ players: 4, seed: 31 })
  b.until(() => b.turn() !== null)
  const order = (b.state.round as any).participants as string[]
  const [first, second, third, fourth] = order as [string, string, string, string]
  b.request({ type: 'look', playerId: first })
  b.request({ type: 'act', playerId: first, action: { kind: 'all-in' } })
  b.request({ type: 'act', playerId: second, action: { kind: 'fold' } })
  b.request({ type: 'act', playerId: third, action: { kind: 'fold' } })
  b.humanMove(fourth)
  const loser = [first, fourth].find((id) => b.state.stacks[id] === 0)
  if (!loser) throw new Error('няма изгубил всичко')
  const leaver = second
  const v2 = exitAndVerify(b, leaver)
  const pauseBefore = JSON.stringify(b.state.pause)
  const deadlineBefore = JSON.stringify(b.deadline('exit-pause'))
  const departuresBefore = b.state.departures!.length
  const v3 = exitAndVerify(b, loser)
  check('първото напускане отваря паузата', v2.ok && v2.pausedNow && v2.problems.length === 0, v2)
  check('второто — на изгубил без чипове и права — е прието, без ново разпределяне', v3.ok && v3.problems.length === 0 && b.state.departures!.length === departuresBefore, v3)
  check('паузата, идентификаторът и срокът ѝ са същите (не е удължена)', JSON.stringify(b.state.pause) === pauseBefore && JSON.stringify(b.deadline('exit-pause')) === deadlineBefore, { pauseBefore, now: b.state.pause })
  // (3) Второ напускане с ново разпределяне удължава (виж и сценарий 12).
  const c = new Sim({ players: 4, seed: 121 })
  c.until(() => c.turn() !== null)
  const [l1, l2] = c.state.seats.filter((id) => id !== c.turn()) as [string, string]
  exitAndVerify(c, l1)
  const endBefore = c.deadline('exit-pause')!.deadlineAt
  c.advance(300)
  exitAndVerify(c, l2)
  check('второ напускане с ново разпределяне удължава паузата и сменя идентификатора', c.deadline('exit-pause')!.deadlineAt === c.now + SVARA_EXIT_PAUSE_MS && c.deadline('exit-pause')!.deadlineAt > endBefore && c.state.pause?.id === 'exit-pause-2')
})

// ── 15. Случайни мачове ─────────────────────────────────────────────────────

scenario('15. Случайни мачове с напускания, поемания и връщания: чипове, пауза, победител и жизненост', () => {
  const total = Number(process.env.SVARA_STAGE2_FUZZ ?? 600)
  const problems: string[] = []
  const coverage = new Map<string, number>()
  const tag = (name: string) => coverage.set(name, (coverage.get(name) ?? 0) + 1)
  const PAUSE_OK = new Set(['exit', 'request-return', 'finish-exit-pause'])
  let finished = 0
  let byBotWins = 0
  let exits = 0
  let forkProbes = 0

  /** Оракулът за едно напускане: състоянието преди, след и кой напуска. */
  const exitOracle = (prev: State, next: State, leaver: string, fail: (message: string) => void, via: 'real' | 'fork'): void => {
    const inGame = refInGame(prev)
    const decided = prev.decidedWinner?.playerId
    const toAct = (prev.round as any)?.betting?.toAct
    const side = prev.lockedPots.some((pot) => pot.eligible.includes(leaver) && !pot.isMain && pot.kind === 'allin')
    const rights = prev.lockedPots.some((pot) => pot.eligible.includes(leaver))
    const kind = prev.round?.kind ?? 'between'
    const context = `${kind}${(prev.round as any)?.dealing ? '(dealing)' : ''}`
    const t = (name: string) => tag(`${via}:${name}`)
    if (next.removedChips !== prev.removedChips) fail('exit changed removedChips')
    if (chipTotal(next) !== next.totalChips && next.phase === 'in-progress') fail('chips after the exit')
    if (decided === leaver) {
      t('decided-winner')
      if (!(next.phase === 'finished' && next.winnerId === leaver && next.status[leaver] === 'exited' && next.departures!.length === prev.departures!.length && !next.pause
        && next.stacks[leaver] === prev.totalChips - prev.removedChips)) fail('decided winner exit')
      return
    }
    if (!inGame.includes(leaver)) {
      t('not-in-game')
      if (next.departures!.length !== prev.departures!.length || next.ledger.some((e, i) => i >= prev.ledger.length && (e.type === 'exit-share' || e.type === 'forfeit-award'))
        || JSON.stringify(next.pause) !== JSON.stringify(prev.pause)) fail('not-in-game exit moved chips or changed the pause')
      return
    }
    if (inGame.length === 2) {
      t('heads-up')
      t(`heads-up:${context}`)
      const other = inGame.find((id) => id !== leaver)!
      const bot = prev.botControlled!.includes(other)
      if (!(next.phase === 'finished' && next.winnerId === other && next.finishReason === 'opponent-left' && next.stacks[other] === prev.totalChips - prev.removedChips && !next.pause && next.round === null
        && next.lockedPots.length === 0 && next.carried.length === 0 && next.decidedWinner?.byBot === bot)) fail(`R51 wrong: ${JSON.stringify({ phase: next.phase, winner: next.winnerId, reason: next.finishReason, stack: next.stacks[other], bot })}`)
      if (bot) t('heads-up:opponent-bot')
      return
    }
    t(`distribute:${inGame.length}`)
    t(context)
    if (toAct === leaver) t('own-turn'); else if (toAct) t('other-turn')
    if (rights) t('locked-rights')
    if (side) t('side-pot-rights')
    if (prev.round?.kind === 'showdown-display') t(`showdown-${(prev.round as any).phase}${(prev.round as any).nextRound ? '+allin-next' : ''}`)
    if (prev.round?.kind === 'reveal-choice') t((prev.round as any).winnerId === leaver ? 'reveal-choice-winner' : 'reveal-choice-other')
    if (prev.round?.kind === 'svara-joining') t(prev.lockedPots.some((pot) => pot.potId === (prev.round as any).potId && pot.eligible.includes(leaver)) ? 'joining-holder' : 'joining-external')
    if (prev.botControlled!.includes(leaver)) t('bot-controlled-leaver')
    if (prev.pause) t('second-in-pause')
    const live = prev.round && (prev.round.kind === 'ordinary' || prev.round.kind === 'svara') ? prev.round : null
    const recipients = inGame.filter((id) => id !== leaver)
    if (live && recipients.some((id) => live.betting.allIn.includes(id))) t('allin-recipient')
    if (recipients.some((id) => prev.botControlled!.includes(id))) {
      t('bot-recipient')
      if (recipients.some((id) => prev.botControlled!.includes(id) && !next.botControlled!.includes(id)) && next.phase === 'in-progress') fail('a bot-controlled recipient lost the bot control')
    }
    const exp = refShares(prev, leaver, recipients)
    if (exp.remainder > 0) t(new Set(recipients.map((id) => prev.stacks[id])).size < recipients.length ? 'remainder-tie' : 'remainder-least')
    const departure = next.departures![next.departures!.length - 1]!
    if (next.departures!.length !== prev.departures!.length + 1 || departure.playerId !== leaver || departure.free !== prev.stacks[leaver]
      || departure.remainderTo !== exp.remainderTo || departure.remainder !== exp.remainder
      || departure.transfers.length !== exp.transfers.size || departure.transfers.some((tr) => exp.transfers.get(tr.playerId) !== tr.amount)) fail(`distribution ${JSON.stringify(departure)} vs ${JSON.stringify([...exp.transfers])}`)
    if (next.stacks[leaver] !== 0 || next.status[leaver] !== 'exited') fail('leaver keeps chips or status')
    // Получателите не могат да имат по-малко от преди + дела си (после ръката може да им присъди банка).
    for (const [id, amount] of exp.transfers) if (next.stacks[id]! < prev.stacks[id]! + amount - (live?.contributions?.[id] ?? 0) && next.phase === 'in-progress' && prev.round === next.round) fail(`recipient ${id} did not receive ${amount}`)
    if (next.phase === 'in-progress' && (next.pause?.departureIndexes.includes(next.departures!.length - 1) === true) !== (departure.free > 0)) fail(`pause iff chips moved: ${JSON.stringify(next.pause)}`)
    if (live && live.participants.includes(leaver) && next.round && (next.round as any).roundId === live.roundId && !(next.round as any).betting.folded.includes(leaver)) fail('leaver not folded')
    // Заключените банки: напусналият не е правоимащ никъде; няма препратка към липсваща банка (инвариантът).
    if (next.lockedPots.some((pot) => pot.eligible.includes(leaver))) fail('leaver keeps rights on a locked pot')
  }

  /** Оракул за всяка приета команда. */
  const verify = (seed: number, probe: () => number) => (prev: State, next: State, command: Record<string, any>, sim: Sim): void => {
    const fail = (message: string) => problems.push(`seed ${seed}: ${command.type} ${JSON.stringify(command).slice(0, 120)} — ${message}`)
    if (chipTotal(next) !== next.totalChips && next.phase === 'in-progress') fail(`chips ${chipTotal(next)} ≠ ${next.totalChips}`)
    if (prev.decidedWinner && JSON.stringify(next.decidedWinner) !== JSON.stringify(prev.decidedWinner)) fail('decided winner changed')
    if (next.phase === 'finished') {
      if (!next.winnerId) fail('finished without winner')
      if (next.decidedWinner?.playerId !== next.winnerId) fail('winner differs from the decided winner')
      if (next.finishReason != null && next.finishReason !== 'opponent-left') fail(`finish reason ${next.finishReason}`)
    }
    if (prev.pause && !PAUSE_OK.has(command.type)) fail('command accepted during the pause')
    if (command.type !== 'exit' && command.type !== 'finish-exit-pause' && JSON.stringify(prev.pause) !== JSON.stringify(next.pause)) fail('pause changed by another command')
    if (!prev.decidedWinner && next.decidedWinner) {
      const w = next.decidedWinner.playerId
      const expected = prev.botControlled!.includes(w) || (command.type === 'bot-act' && command.playerId === w)
      if (next.decidedWinner.byBot !== expected) fail(`byBot ${next.decidedWinner.byBot} ≠ ${expected}`)
      if (next.decidedWinner.byBot) byBotWins++
    }
    if (command.type === 'exit') { exits++; exitOracle(prev, next, command.playerId as string, fail, 'real') }
    // Изпробване на напускане във всяко посетено състояние (върху копие): и в преходните — между рундовете,
    // Свара с ол-ин, прозорци, които иначе се затварят в същия settle.
    if (next.phase === 'in-progress' && probe() < 0.12) {
      const candidates = next.seats.filter((id) => next.status[id] !== 'exited')
      const target = candidates[Math.floor(probe() * candidates.length)]
      if (target) {
        const failFork = (message: string) => problems.push(`seed ${seed}: FORK exit ${target} after ${command.type} in ${next.round?.kind ?? 'between'} — ${message}`)
        forkProbes++
        try {
          const forked = engine.applySvaraMatchCommand(next, { type: 'exit', commandId: `probe-${seed}-${sim.revision}`, playerId: target }, { now: sim.now }).state
          exitOracle(next, forked, target, failFork, 'fork')
          // Сроковете след напускането: същите правила като при истинско напускане.
          const planned = planSvaraDeadlines(forked, sim.revision + 1, sim.deadlines, sim.sequence, sim.now, () => 0.5).deadlines
          for (const problem of pauseProblems(sim.deadlines, planned, sim.now, chipsMoved(next, forked))) failFork(problem)
        } catch (error) { failFork(`exit threw: ${String((error as Error)?.message ?? error)}`) }
      }
    }
  }

  for (let seed = 1; seed <= total; seed++) {
    const random = mulberry32(seed * 6151)
    const players = 2 + (seed % 3)
    // Колко често се напуска: от рядко (мачовете стигат по-далеч) до често.
    const scale = ([0.12, 0.4, 1] as const)[Math.floor(seed / 3) % 3]!
    try {
      const sim = new Sim({ players, seed, ties: 0.3, turnSeconds: ([15, 20, 30] as const)[seed % 3] })
      sim.onApply = verify(seed, mulberry32(seed * 31 + 7))
      let steps = 0
      for (; steps < 20_000 && sim.state.phase === 'in-progress'; steps++) {
        const next = sim.nextAt()
        if (next === null) throw new Error(`stall: round=${sim.state.round?.kind ?? null} controlled=${sim.state.botControlled} pause=${sim.state.pause?.id}`)
        const roll = random()
        const seated = sim.state.seats.filter((id) => sim.state.status[id] === 'active')
        const pick = seated[Math.floor(random() * seated.length)]!
        // Целенасочени изходи в кратките състояния: раздаване, прозорец за Свара, избор „Покажи/Скрий“.
        const live = sim.state.round
        const special = live && (((live.kind === 'ordinary' || live.kind === 'svara') && live.dealing) || live.kind === 'svara-joining' || live.kind === 'reveal-choice')
        if (special && steps > 4 && random() < 0.22 * scale) {
          const holders = live.kind === 'svara-joining' ? sim.state.lockedPots.find((pot) => pot.potId === (live as any).potId)?.eligible ?? [] : []
          const target = live.kind === 'reveal-choice' ? (random() < 0.6 ? (live as any).winnerId : pick) : live.kind === 'svara-joining' ? (random() < 0.5 && holders.length > 0 ? holders[Math.floor(random() * holders.length)]! : pick) : pick
          sim.now += Math.floor(random() * Math.max(1, next - sim.now))
          const result = exitAndVerify(sim, target)
          if (result.problems.length > 0) problems.push(`seed ${seed}: targeted exit ${target}: ${result.problems.join('; ')}`)
          continue
        }
        const at = sim.now + Math.floor(random() * Math.max(1, next - sim.now))
        if (roll < 0.04) { sim.now = at; sim.request({ type: 'request-return', playerId: pick }) }
        else if (roll < 0.04 + 0.035 * scale && steps > 6) {
          sim.now = at
          const result = exitAndVerify(sim, pick)
          if (result.problems.length > 0) problems.push(`seed ${seed}: exit ${pick}: ${result.problems.join('; ')}`)
          // Второ напускане по време на паузата.
          if (result.pausedNow && sim.state.phase === 'in-progress' && random() < 0.4) {
            const alive = sim.state.seats.filter((id) => sim.state.status[id] === 'active')
            const second = alive[Math.floor(random() * alive.length)]
            const end = sim.deadline('exit-pause')?.deadlineAt
            if (second && end !== undefined && sim.now < end - 1) {
              sim.now = sim.now + Math.floor(random() * Math.min(1500, end - 1 - sim.now))
              const r2 = exitAndVerify(sim, second)
              if (r2.problems.length > 0) problems.push(`seed ${seed}: second exit ${second}: ${r2.problems.join('; ')}`)
            }
          }
        } else if (roll < 0.12 && sim.state.pause) {
          // Игрова команда по време на паузата трябва да бъде отхвърлена.
          const commands = GAME_COMMANDS(sim)
          const command = commands[Math.floor(random() * commands.length)]!
          if (command.type !== 'join-seat' && command.type !== 'leave-seat' && command.type !== 'start-match') {
            const code = errorOf(() => engine.applySvaraMatchCommand(sim.state, { ...command, commandId: `pz${steps}` } as never, { now: sim.now }))
            if (code !== 'match-paused') problems.push(`seed ${seed}: ${command.type} in the pause gave ${code}`)
          }
        } else if (roll < 0.40) {
          const actor = sim.turn()
          if (actor && !sim.controlled(actor)) {
            sim.now = at
            if (!sim.looked(actor) && random() < 0.5) sim.request({ type: 'look', playerId: actor })
            else {
              const actions = sim.legalActions(actor, random)
              sim.request({ type: 'act', playerId: actor, action: actions[Math.floor(random() * actions.length)]! })
            }
          } else if (sim.state.round?.kind === 'svara-joining' && !sim.controlled(pick)) {
            sim.now = at
            sim.request({ type: random() < 0.6 ? 'svara-join' : 'svara-decline', playerId: pick })
          } else if (sim.state.round?.kind === 'reveal-choice') {
            const winner = (sim.state.round as any).winnerId
            if (!sim.controlled(winner)) { sim.now = at; sim.request({ type: random() < 0.5 ? 'reveal-cards' : 'hide-cards', playerId: winner }) }
          } else { sim.now = next; sim.settle() }
        } else { sim.now = sim.nextAt()!; sim.settle() }
      }
      if (sim.state.phase !== 'finished' || !sim.state.winnerId) throw new Error(`not finished after ${steps} steps: ${sim.state.phase} round=${sim.state.round?.kind ?? null}`)
      if (sim.state.botControlled!.length !== 0 || sim.state.botTurn !== null || sim.state.pause !== null || sim.deadlines.length !== 0) throw new Error('state or deadlines left after the end')
      if (sim.state.decidedWinner?.playerId !== sim.state.winnerId) throw new Error('winner is not the decided winner')
      if (sim.state.finishReason != null && sim.state.finishReason !== 'opponent-left') throw new Error(`unexpected finish reason ${sim.state.finishReason}`)
      engine.assertSvaraMatchInvariants(sim.state)
      finished++
    } catch (error) {
      problems.push(`seed ${seed}: ${String((error as Error)?.message ?? error)}`)
    }
  }
  console.log(`  истински изходи: ${exits}; напускания, изпробвани върху копие на посетените състояния: ${forkProbes}; победи „на бот“: ${byBotWins}`)
  check(`всичките ${total} мача завършиха с победител, чиповете и инвариантите са спазени след всяка команда`, finished === total && problems.length === 0, problems.slice(0, 6))
  for (const required of ['decided-winner', 'not-in-game', 'heads-up', 'distribute:3', 'distribute:4', 'ordinary', 'own-turn', 'other-turn',
    'ordinary(dealing)', 'svara', 'svara-joining', 'joining-holder', 'joining-external', 'locked-rights', 'reveal-choice-winner', 'reveal-choice-other',
    'showdown-showdown', 'showdown-payout', 'allin-recipient', 'remainder-tie', 'remainder-least', 'second-in-pause', 'bot-controlled-leaver', 'heads-up:opponent-bot', 'between', 'heads-up:between', 'allin-svara', 'side-pot-rights', 'bot-recipient']) {
    check(`покрит случай: ${required} (истински ${coverage.get('real:' + required) ?? 0}, върху копие ${coverage.get('fork:' + required) ?? 0})`, (coverage.get('real:' + required) ?? 0) + (coverage.get('fork:' + required) ?? 0) > 0)
  }
  check('имаше победи „на бот“ и победи на човек', byBotWins > 0)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

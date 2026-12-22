/**
 * Общ драйвер за тестовете на заместващите ботове в „Свара“ (Етапи 3А–3Г): истинският engine и истинската
 * planSvaraDeadlines с изкуствен часовник, правилото „първо изтеклите срокове, после входящата заявка“,
 * независим оракул (refInGame, refShares) и помощници за състоянието. Изнесен от checkSvaraBotLeaveStage2.ts
 * (Етап 2); старите тестове не се променят.
 *
 * Допълнение за Етап 3А: `keyed: true` дава на командите ключовете на runtime-а
 * (`['p', playerId, id]` за участнически, `['s', id]` за системни) — само такива записи минават проверката
 * на записите (validateSvaraStoredMatch); и `toStored()` — SvaraStoredMatch на текущото състояние.
 */

import * as engine from '../../src/games/svara/engine/index.js'
import { svaraAffordableBetTotals, svaraBetSizeLadder } from '../../src/games/svara/engine/svaraBetSizes.js'
import { planSvaraDeadlines, type SvaraDeadline } from '../../src/games/svara/runtime/svaraDeadlines.js'
import { svaraParticipantCommandKey, svaraSystemCommandKey } from '../../src/games/svara/runtime/svaraMatchRuntime.js'
import type { SvaraStoredMatch } from '../../src/games/svara/runtime/svaraPersistence.js'

export function mulberry32(seed: number): () => number {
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
export const TIE1 = 'AC KH QD', TIE2 = 'AH KD QC', TIE3 = 'AD KC QH'
export const LOW = '9C 8S JD', LOW2 = '9S 8C JH', LOW3 = '7H 8H 9D'
export const STRONG = '7S 7H 7D' // три седмици (34) — по-силно от TIE*

export type Decision = engine.SvaraBotDecision
export type Hands = Record<string, string>
export type Options = { onApply?: Sim['onApply']; keyed?: boolean; botStrategy?: engine.SvaraBotStrategy; players?: number; turnSeconds?: 15 | 20 | 30; rules?: 2 | null; seed?: number; ties?: number; deals?: Hands[] }
export type Applied = { at: number; command: Record<string, any> }
export type State = engine.SvaraMatchState

// ── Независими от двигателя помощни функции (оракул) ────────────────────────

export function clockwiseAfter(seats: readonly string[], after: string, members: readonly string[]): string[] {
  const start = seats.indexOf(after)
  const result: string[] = []
  for (let step = 1; step <= seats.length; step += 1) {
    const id = seats[(start + step) % seats.length]!
    if (members.includes(id)) result.push(id)
  }
  return result
}
export const inSeatOrder = (seats: readonly string[], members: readonly string[]) => seats.filter((id) => members.includes(id))

/** R38 по определение: активен и (свободни чипове, или права върху заключена банка, или неотказал в неуредена ръка). */
export function refInGame(state: State): string[] {
  const round = state.round
  const live = round && (round.kind === 'ordinary' || round.kind === 'svara') ? round : null
  return state.seats.filter((id) => {
    if (state.status[id] !== 'active') return false
    return state.stacks[id]! > 0 || state.lockedPots.some((pot) => pot.eligible.includes(id)) || (!!live && live.participants.includes(id) && !live.betting.folded.includes(id))
  })
}

/** R27/R40 по определение: поравно; остатъкът — при най-малко чипове преди разпределянето, при равенство първият по часовниковата стрелка. */
export function refShares(prev: State, leaver: string, recipients: string[]): { transfers: Map<string, number>; remainderTo: string | null; remainder: number } {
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

export const sumValues = (record: Record<string, number>) => Object.values(record).reduce((a, b) => a + b, 0)
/** Всичко в играта: стекове + внесено в ръката + заключени + пренесени + изваждани = начални чипове. */
export function chipTotal(state: State): number {
  const round = state.round
  let staked = 0
  if (round && (round.kind === 'ordinary' || round.kind === 'svara')) staked = sumValues(round.contributions) + (round.kind === 'ordinary' ? round.deadMoney : 0)
  return sumValues(state.stacks) + staked + state.lockedPots.reduce((a, p) => a + p.amount, 0) + state.carried.reduce((a, c) => a + c.amount, 0) + state.removedChips
}

export const errorOf = (run: () => void): string => {
  try { run(); return 'no error' } catch (error) { return error instanceof engine.SvaraMatchError ? error.code : String(error) }
}

// ── Драйвер: истински engine + истинско планиране + изкуствен часовник ──────

export class Sim {
  state: State
  now = 1_800_000_000_000
  deadlines: SvaraDeadline[] = []
  log: Applied[] = []
  readonly ids: string[]
  sequence = 0
  revision = 0
  private commands = 0
  private readonly keyed: boolean
  private readonly botStrategy: engine.SvaraBotStrategy | undefined
  private readonly botSeed: string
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
    this.keyed = options.keyed === true
    this.onApply = options.onApply ?? null
    this.botStrategy = options.botStrategy
    this.botSeed = (seed >>> 0).toString(16).padStart(16, '0')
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

  /** Записът, който runtime-ът би пазил за текущото състояние (само с `keyed: true` минава проверката на записите). */
  toStored(): SvaraStoredMatch {
    return { formatVersion: 1, matchId: this.state.config.tableId, state: this.state, revision: this.revision, deadlines: this.deadlines, deadlineSequence: this.sequence }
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
    const env: engine.SvaraMatchEnv = { random: { nextInt: (max: number) => Math.floor(this.dealRandom() * max) }, now: this.now, strictBetSizes: true }
    if (this.rules === 2) { env.rulesVersion = 2; env.botSeed = this.botSeed; if (this.botStrategy) env.botStrategy = this.botStrategy }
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
    const serial = ++this.commands
    const full = { ...command, commandId: this.keyed ? commandKey(command, serial) : `c${serial}` }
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
    if (this.rules === null) {
      // Старите правила — като runtime.getAutomaticCommand.
      if (view.atBoundary && view.returningPlayerIds.length > 0) return { type: 'activate-returns' }
      if (view.actorAbsent && view.actorId && view.roundId) return { type: 'turn-timeout', playerId: view.actorId, roundId: view.roundId, actionVersion: view.actionVersion }
    }
    if (!state.round) {
      const startable = state.lockedPots.some((pot) => pot.kind === 'ordinary' && pot.eligible.every((id) => state.status[id] === 'active'))
      const funded = state.seats.filter((id) => (state.status[id] === 'active' || (this.rules === null && state.status[id] === 'absent')) && state.stacks[id]! > 0)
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
    // Само допустимите размери (единният източник svaraBetSizes.ts) — сървърът отхвърля всички други.
    const ladder = svaraBetSizeLadder(o)
    const pickTotal = (kind: 'bet' | 'blind-bet'): number | null => {
      const totals = ladder?.kind === kind ? svaraAffordableBetTotals(ladder) : []
      return totals.length === 0 ? null : random() < 0.8 ? totals[0]! : totals[Math.floor(random() * totals.length)]!
    }
    const actions: engine.SvaraBettingAction[] = []
    if (o.noBet) actions.push({ kind: 'no-bet' })
    if (o.stayBlind) actions.push({ kind: 'stay-blind' })
    if (o.call !== null) actions.push({ kind: 'call' }, { kind: 'call' })
    const betTotal = o.bet ? pickTotal('bet') : null
    if (betTotal !== null) actions.push({ kind: 'bet', total: betTotal })
    const blindTotal = o.blindBet ? pickTotal('blind-bet') : null
    if (blindTotal !== null) actions.push({ kind: 'blind-bet', total: blindTotal })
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
      // Старите правила (само за сравнение на записите): срокове за присъствие и общ бюджет за отсъствие.
      case 'presence-wait': return { type: 'finish-presence-wait', winnerId: deadline.playerId }
      case 'absence-limit': return { type: 'absence-limit-expired', playerId: deadline.playerId }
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


const PARTICIPANT_TYPES = new Set(['join-seat', 'leave-seat', 'start-match', 'look', 'act', 'svara-join', 'svara-decline', 'request-return', 'exit', 'reveal-cards', 'hide-cards'])
/** Ключът на командата в пространството на runtime-а (участническо или системно). */
export function commandKey(command: Record<string, any>, serial: number): string {
  return PARTICIPANT_TYPES.has(command.type) ? svaraParticipantCommandKey(command.playerId, `t${serial}`) : svaraSystemCommandKey(`t${serial}`)
}

/**
 * checkSvaraBotControlStage1.ts — Етап 1 на заместващия бот в „Свара“
 * (docs/svara-bot-takeover-architecture.md, раздели 0 и 14): състоянието и
 * командите в engine-а и чистото планиране на сроковете, само при новите правила.
 *
 * Драйверът ползва истинския engine и истинската planSvaraDeadlines с изкуствен
 * часовник и следва правилото на lifecycle-а „първо изтеклите срокове, после
 * входящата заявка“. Самото изпълнение на 'bot-action' от lifecycle-а, изборът
 * на ход по стратегия и записът/рестартът са Етап 3 — тук решенията са тестови.
 *
 * Пускане: npx tsx scripts/checkSvaraBotControlStage1.ts
 *   SVARA_STAGE1_FUZZ=<брой случайни мачове> (по подразбиране 400)
 */

import * as engine from '../src/games/svara/engine/index.js'
import { planSvaraDeadlines, SVARA_BOT_DELAY_MAX_MS, SVARA_BOT_DELAY_MIN_MS, type SvaraDeadline } from '../src/games/svara/runtime/svaraDeadlines.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 700)}`}`) }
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

const TIE1 = 'AC KH QD', TIE2 = 'AH KD QC', TIE3 = 'AD KC QH'
const LOW = '9C 8S JD', LOW2 = '9S 8C JH'

function deckByPosition(hands: readonly string[]) {
  const ids = hands.map((_, i) => `s${i}`)
  return engine.buildSvaraDeckForHands(ids, Object.fromEntries(ids.map((id, i) => [id, hands[i]!])))
}

type Decision = engine.SvaraBotDecision
type Options = { players?: number; turnSeconds?: 15 | 20 | 30; rules?: 2 | null; seed?: number; ties?: number }
type Applied = { at: number; command: Record<string, any> }

/** Истински engine + истинско планиране + изкуствен часовник. */
class Sim {
  state: engine.SvaraMatchState
  now = 1_800_000_000_000
  deadlines: SvaraDeadline[] = []
  log: Applied[] = []
  readonly ids: string[]
  private sequence = 0
  private revision = 0
  private commands = 0
  private readonly rules: 2 | null
  private readonly dealRandom: () => number
  private readonly delayRandom: () => number
  private readonly botRandom: () => number
  private readonly ties: number
  /** Решенията на бота в сценарий; по подразбиране — случаен позволен ход. */
  decide: ((sim: Sim, playerId: string, kind: 'turn' | 'join') => Decision) | null = null

  constructor(options: Options = {}) {
    const players = options.players ?? 3
    const seed = options.seed ?? 1
    this.rules = options.rules === undefined ? 2 : options.rules
    this.dealRandom = mulberry32(seed)
    this.delayRandom = mulberry32(seed + 1000)
    this.botRandom = mulberry32(seed + 2000)
    this.ties = options.ties ?? 0
    this.ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
    this.state = engine.createSvaraMatch({ tableId: `t-${seed}`, capacity: players as 2 | 3 | 4, entryFee: 5000, startMode: 'manual', creatorId: 'p1', turnSeconds: options.turnSeconds ?? 15 })
    for (const id of this.ids.slice(1)) this.apply({ type: 'join-seat', playerId: id })
    this.apply({ type: 'start-match', playerId: 'p1' })
    this.settle()
  }

  private env(command: Record<string, any>): engine.SvaraMatchEnv {
    const env: engine.SvaraMatchEnv = { random: { nextInt: (max: number) => Math.floor(this.dealRandom() * max) }, now: this.now }
    if (this.rules === 2) env.rulesVersion = 2
    if (this.ties > 0 && (command.type === 'start-next-round' || command.type === 'svara-start') && this.dealRandom() < this.ties) {
      const count = command.type === 'svara-start'
        ? this.state.lockedPots.find((pot) => pot.potId === (this.state.round as any).potId)!.eligible.length
        : this.state.seats.filter((id) => this.state.status[id] === 'active' && this.state.stacks[id]! > 0).length
      if (count >= 2) {
        const hands = count === 2 ? [TIE1, TIE2] : count === 3 ? (this.dealRandom() < 0.5 ? [TIE1, TIE2, TIE3] : [TIE1, TIE2, LOW]) : [TIE1, TIE2, TIE3, LOW]
        env.createDeck = () => deckByPosition(hands)
      }
    }
    return env
  }

  private apply(command: Record<string, any>): void {
    const full = { ...command, commandId: `c${++this.commands}` }
    const result = engine.applySvaraMatchCommand(this.state, full as never, this.env(full))
    this.state = result.state
    this.revision++
    const plan = planSvaraDeadlines(this.state, this.revision, this.deadlines, this.sequence, this.now, this.delayRandom)
    this.deadlines = plan.deadlines
    this.sequence = plan.deadlineSequence
    this.log.push({ at: this.now, command: full })
  }

  /** Копие на сървърното getAutomaticCommand за новите правила (без отсъстващи и завръщания). */
  private automatic(): Record<string, any> | null {
    const state = this.state
    if (state.phase !== 'in-progress') return null
    const view = engine.describeSvaraLifecycle(state)
    if (view.pause) return null // Етап 2: по време на паузата автоматичните преходи чакат (R48)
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

  /** Позволените залогови действия в момента (за тестовия бот и тестовите хора). */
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

  /** Всичко изтекло и автоматично към момента `now`. */
  settle(): void {
    for (let step = 0; step < 200; step++) {
      const expired = this.deadlines.filter((d) => d.deadlineAt <= this.now).sort((a, b) => a.deadlineAt - b.deadlineAt || a.generation - b.generation)[0]
      if (expired) { this.apply(this.commandFor(expired)); continue }
      const command = this.automatic()
      if (!command) return
      this.apply(command)
    }
    throw new Error('settle does not converge')
  }

  nextAt(): number | null {
    return this.deadlines.length > 0 ? Math.min(...this.deadlines.map((d) => d.deadlineAt)) : null
  }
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

  turn(): string | null {
    const view = engine.describeSvaraLifecycle(this.state)
    return view.actorId
  }
  deadline(kind: SvaraDeadline['kind']): SvaraDeadline | undefined { return this.deadlines.find((d) => d.kind === kind) }
  controlled(playerId: string): boolean { return this.state.botControlled?.includes(playerId) ?? false }
  /** Изчаква хода на когото и да е и го оставя да изтече → заместен. */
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
}

const errorOf = (run: () => void): string => {
  try { run(); return 'no error' } catch (error) { return error instanceof engine.SvaraMatchError ? error.code : String(error) }
}

// ── 1. Старите правила ──────────────────────────────────────────────────────

scenario('1. Без изричната опция мачът е изцяло по старите правила', () => {
  const sim = new Sim({ rules: null })
  check('няма полета на новите правила в състоянието', !('rulesVersion' in sim.state) && !('botControlled' in sim.state) && !('botTurn' in sim.state))
  sim.until(() => sim.turn() !== null)
  const view = engine.describeSvaraLifecycle(sim.state)
  check('описанието за планировчика е без новите полета', !('botTurn' in view) && !('botJoinPlayerIds' in view))
  const actor = sim.turn()!
  check('bot-act се отказва', sim.request({ type: 'bot-act', playerId: actor, roundId: sim.state.round!.roundId, actionVersion: 0, botMoves: 0, decision: { kind: 'look' } }) === 'not-allowed')
  sim.advanceTo(sim.deadline('turn')!.deadlineAt)
  check('изтекъл ход = „Липсва“ и фолд, както досега', sim.state.status[actor] === 'absent' && !sim.deadline('bot-action'), sim.state.status)
  let draws = 0
  planSvaraDeadlines(sim.state, 1, [], 0, sim.now, () => { draws++; return 0.5 })
  check('планирането не тегли случайно забавяне при старите правила', draws === 0)
})

// ── 2. Поемане ──────────────────────────────────────────────────────────────

scenario('2. Първи пропуснат ход: ботът поема, без фолд и без „Липсва“', () => {
  for (const seconds of [15, 20, 30] as const) {
    const sim = new Sim({ turnSeconds: seconds })
    check(`(${seconds} s) мачът е с новите правила и без заместени`, sim.state.rulesVersion === 2 && sim.state.botControlled!.length === 0 && sim.state.botTurn === null)
    sim.until(() => sim.turn() !== null)
    const actor = sim.turn()!
    const turn = sim.deadline('turn')!
    check(`(${seconds} s) срокът за хода е времето на масата`, turn.deadlineAt - sim.now === seconds * 1000, turn.deadlineAt - sim.now)
    sim.advanceTo(turn.deadlineAt - 1)
    check(`(${seconds} s) преди срока няма поемане`, !sim.controlled(actor))
    sim.advance(1)
    const betting = (sim.state.round as any).betting
    check(`(${seconds} s) играчът е заместен, активен, не е фолднал и още е на ход`,
      sim.controlled(actor) && sim.state.status[actor] === 'active' && !betting.folded.includes(actor) && betting.toAct === actor)
    const bot = sim.deadline('bot-action')!
    check(`(${seconds} s) има срок за бота 1–2 s и няма срок 'turn'`,
      !!bot && !sim.deadline('turn') && bot.deadlineAt - sim.now >= SVARA_BOT_DELAY_MIN_MS && bot.deadlineAt - sim.now <= SVARA_BOT_DELAY_MAX_MS, sim.deadlines)
  }
  const sim = new Sim()
  const actor = sim.takeOver()
  const view = engine.describeSvaraLifecycle(sim.state)
  check('повторно изтичане за същия ход се отказва', sim.request({ type: 'turn-timeout', playerId: actor, roundId: view.roundId, actionVersion: view.actionVersion }) === 'not-allowed')
  check('остарял turn-timeout (друг пореден номер) се отказва', sim.request({ type: 'turn-timeout', playerId: actor, roundId: view.roundId, actionVersion: view.actionVersion + 1 }) === 'not-allowed')
  for (const command of [{ type: 'set-absent', playerId: actor, absent: true }, { type: 'absence-expired', playerId: actor },
    { type: 'absence-limit-expired', playerId: actor }, { type: 'activate-returns' }, { type: 'finish-presence-wait', winnerId: actor }]) {
    check(`командата на старите правила '${command.type}' се отказва`, sim.request(command) === 'not-allowed')
  }
  for (const command of [{ type: 'look' }, { type: 'act', action: { kind: 'fold' } }, { type: 'svara-join' }, { type: 'svara-decline' }, { type: 'reveal-cards' }, { type: 'hide-cards' }]) {
    check(`заместеният не може сам да изпрати '${command.type}'`, sim.request({ ...command, playerId: actor }) === 'player-bot-controlled')
  }
  const next = new Sim()
  const first = next.takeOver()
  next.until(() => next.turn() !== null && next.turn() !== first)
  next.until(() => next.turn() === first || next.state.phase !== 'in-progress')
  check('на следващия си ход заместеният получава ход на бота веднага, без таймера на масата',
    next.state.phase === 'in-progress' && next.controlled(first) && !!next.state.botTurn && !!next.deadline('bot-action') && !next.deadline('turn'), next.deadlines)
})

// ── 3. Всички действия на бота ──────────────────────────────────────────────

scenario('3. Ботът изпълнява поглеждане и залог последователно; поредни възможности', () => {
  const sim = new Sim()
  const actor = sim.takeOver()
  sim.decide = (s, id) => (s.looked(id) ? { kind: 'act', action: s.legalActions(id, () => 0)[0]! } : { kind: 'look' })
  const first = sim.deadline('bot-action')!
  sim.advanceTo(first.deadlineAt)
  check('ботът погледна; ходът остава негов', sim.looked(actor) && sim.turn() === actor && sim.state.botTurn!.botMoves === 1)
  const second = sim.deadline('bot-action')!
  check('за следващото действие има нов срок 1–2 s', second.key !== first.key && second.deadlineAt - sim.now >= 1000 && second.deadlineAt - sim.now <= 2000)
  const stale = { type: 'bot-act', playerId: actor, roundId: first.roundId, actionVersion: first.actionVersion, botMoves: 0, decision: { kind: 'act', action: { kind: 'fold' } } }
  check('остарялата възможност (преди поглеждането) се отказва', sim.request(stale) === 'not-allowed')
  check('второ „поглеждане“ не е действие и се отказва', sim.request({ ...stale, botMoves: 1, decision: { kind: 'look' } }) === 'not-allowed')
  const refused = new Sim()
  const blindActor = refused.takeOver()
  const turn = refused.state.botTurn!
  check('непозволен ход на бота се отказва от същите правила за залагане като на човека',
    refused.request({ type: 'bot-act', playerId: blindActor, roundId: turn.roundId, actionVersion: turn.actionVersion, botMoves: 0, decision: { kind: 'act', action: { kind: 'stay-blind' } } }) === 'betting:invalid-action'
    && refused.state.botTurn!.botMoves === 0 && refused.turn() === blindActor)
  sim.advanceTo(second.deadlineAt)
  check('залогът след поглеждането не е блокиран', sim.turn() !== actor, sim.state.round)
})

// ── 4. Връщане ──────────────────────────────────────────────────────────────

scenario('4. „Върни се“ на собствен ход: само до вече планирания момент', () => {
  const sim = new Sim()
  const actor = sim.takeOver()
  const planned = sim.deadline('bot-action')!
  sim.advance(300)
  check('връщането е веднага', sim.request({ type: 'request-return', playerId: actor }) === 'ok' && !sim.controlled(actor))
  check('планираният момент не се мести и няма нов срок за хода',
    sim.deadline('bot-action')!.deadlineAt === planned.deadlineAt && sim.deadline('bot-action')!.generation === planned.generation && !sim.deadline('turn'), sim.deadlines)
  check('повторно „Върни се“ е безвредно', sim.request({ type: 'request-return', playerId: actor }) === 'ok' && sim.deadline('bot-action')!.generation === planned.generation)
  const view = engine.describeSvaraLifecycle(sim.state)
  check('върнатият не може да получи нов таймер чрез turn-timeout', sim.request({ type: 'turn-timeout', playerId: actor, roundId: view.roundId, actionVersion: view.actionVersion }) === 'not-allowed')
  check('човекът поглежда', sim.request({ type: 'look', playerId: actor }) === 'ok')
  check('поглеждането не мести момента', sim.deadline('bot-action')!.deadlineAt === planned.deadlineAt && !sim.deadline('turn'))
  sim.humanMove(actor)
  check('човекът залага навреме; ботът не действа за този ход', sim.turn() !== actor && !sim.controlled(actor))
  check('нито едно действие на бот не е изпълнено', !sim.log.some((entry) => entry.command.type === 'bot-act' && entry.command.playerId === actor))
  sim.until(() => sim.turn() === actor || sim.state.phase !== 'in-progress')
  check('следващият му редовен ход е с таймера на масата (R16)', sim.deadline('turn')?.playerId === actor && sim.deadline('turn')!.deadlineAt - sim.now === 15_000, sim.deadlines)
})

scenario('5. Върнат, но не действал навреме: ботът довършва само планирания ход и НЕ поема отново (едно натискане стига)', () => {
  const sim = new Sim()
  const actor = sim.takeOver()
  sim.decide = (s, id) => (s.looked(id) ? { kind: 'act', action: s.legalActions(id, () => 0)[0]! } : { kind: 'look' })
  const planned = sim.deadline('bot-action')!
  sim.request({ type: 'request-return', playerId: actor })
  sim.advanceTo(planned.deadlineAt - 1)
  check('до момента човекът управлява', !sim.controlled(actor) && !sim.looked(actor))
  sim.advance(1)
  check('в планирания момент ботът действа (поглежда), но не поема управлението отново', !sim.controlled(actor) && sim.looked(actor))
  const second = sim.deadline('bot-action')!
  check('довършването на хода остава с момента на бота (без нов таймер за човека)', !!second && !sim.deadline('turn'), sim.deadlines)
  sim.advanceTo(second.deadlineAt)
  check('ботът е довършил хода; човекът не е заместен и не е нужно второ „Върни се“', sim.turn() !== actor && !sim.controlled(actor))
  check('в журнала няма второ връщане', sim.log.filter((e) => e.command.type === 'request-return').length === 1)
  sim.until(() => sim.turn() === actor || sim.state.phase !== 'in-progress')
  if (sim.state.phase === 'in-progress') {
    check('на следващия си ход човекът получава пълното стандартно време (15 s) и ходът му не е на бота',
      sim.deadline('turn')?.playerId === actor && sim.deadline('turn')!.deadlineAt - sim.now === 15_000 && !sim.state.botTurn, sim.deadlines)
  }
})

scenario('5б. Бот на ход на ДРУГ участник: връщането е веднага и човекът получава пълното време на своя ход', () => {
  const sim = new Sim({ seed: 17, players: 3 })
  const actor = sim.takeOver()
  // Изчакваме ходът да мине към друг участник; заместеният остава в botControlled.
  sim.decide = (s, id) => (s.looked(id) ? { kind: 'act', action: s.legalActions(id, () => 0)[0]! } : { kind: 'look' })
  sim.until(() => sim.turn() !== null && sim.turn() !== actor)
  check('заместеният още е под бота, а ходът е на друг', sim.controlled(actor) && sim.turn() !== actor)
  check('връщането е веднага', sim.request({ type: 'request-return', playerId: actor }) === 'ok' && !sim.controlled(actor))
  sim.until(() => sim.turn() === actor || sim.state.phase !== 'in-progress')
  if (sim.state.phase === 'in-progress') {
    check('на своя ход човекът има пълното време и няма ход на бота', sim.deadline('turn')?.playerId === actor && sim.deadline('turn')!.deadlineAt - sim.now === 15_000 && !sim.state.botTurn && !sim.controlled(actor), sim.deadlines)
  }
})

scenario('6. Колкото и връщания да има, планираният момент на текущия ход не се мести (R13/R14)', () => {
  for (const seed of [3, 11, 29, 47, 101]) {
    const sim = new Sim({ seed, players: 3 })
    const press = mulberry32(seed + 5)
    let count = 0
    let moved = 0
    let botActsAfterReturn = 0
    // Никой не действа: хората са неактивни, всичко водят сроковете.
    for (let step = 0; step < 4000 && sim.state.phase === 'in-progress'; step++) {
      const next = sim.nextAt()!
      const turn = sim.state.botTurn
      const planned = turn ? sim.deadline('bot-action') : null
      // Натискане само на собствения ход: извън него връщането законно дава таймера на масата.
      if (turn && planned && planned.playerId === turn.playerId && press() < 0.7 && next - sim.now > 2) {
        sim.now += 1 + Math.floor(press() * (next - sim.now - 2))
        for (let i = 0; i < 1 + Math.floor(press() * 3); i++) { sim.request({ type: 'request-return', playerId: turn.playerId }); count++ }
        const after = sim.deadline('bot-action')
        if (!after || after.deadlineAt !== planned.deadlineAt || after.generation !== planned.generation) moved++
        else botActsAfterReturn++
      }
      sim.now = sim.nextAt()!
      sim.settle()
    }
    check(`seed ${seed}: ${count} връщания не преместват нито един планиран момент`, count > 0 && moved === 0 && botActsAfterReturn > 0, { count, moved, botActsAfterReturn })
  }
})

scenario('7. Връщане извън собствения ход и по време на раздаването', () => {
  const sim = new Sim()
  const actor = sim.takeOver()
  sim.until(() => sim.turn() !== null && sim.turn() !== actor && !sim.controlled(sim.turn()!))
  const other = sim.deadline('turn')!
  sim.advance(2000)
  sim.request({ type: 'request-return', playerId: actor })
  check('чуждият таймер не се променя (R17)', sim.deadline('turn')!.deadlineAt === other.deadlineAt && sim.deadline('turn')!.generation === other.generation)
  sim.until(() => sim.turn() === actor || sim.state.phase !== 'in-progress')
  check('на своя ход върнатият получава таймера на масата', sim.deadline('turn')?.playerId === actor && !sim.deadline('bot-action'), sim.deadlines)

  const dealing = new Sim()
  const taken = dealing.takeOver()
  // Ботовете само пасуват, за да не свърши мачът преди следващото раздаване.
  dealing.decide = () => ({ kind: 'act', action: { kind: 'fold' } })
  dealing.until(() => (dealing.state.round as any)?.dealing === true)
  check('по време на раздаването няма ход на бота', dealing.state.botTurn === null && !dealing.deadline('bot-action') && dealing.controlled(taken), dealing.deadlines)
  dealing.request({ type: 'request-return', playerId: taken })
  check('връщане по време на раздаване е веднага', !dealing.controlled(taken))
  dealing.until(() => dealing.turn() === taken || dealing.state.phase !== 'in-progress')
  check('после ходът му е редовен', dealing.deadline('turn')?.playerId === taken, dealing.deadlines)
})

/** Равенство между p-тата → прозорец за включване в Свара. */
function toSvaraWindow(sim: Sim, takenOver: string[]): void {
  // Заместените „влизат“ в равенството, останалите пасуват; тестовият бот плаща.
  sim.decide = (s, id, kind) => {
    if (kind === 'join') return { kind: 'svara-join' }
    const o = s.options(id)
    return { kind: 'act', action: o.call !== null ? { kind: 'call' } : o.bet ? { kind: 'bet', total: o.bet.min } : o.noBet ? { kind: 'no-bet' } : { kind: 'fold' } }
  }
  for (let step = 0; step < 400 && sim.state.round?.kind !== 'svara-joining'; step++) {
    const actor = sim.turn()
    if (actor && !sim.controlled(actor)) {
      if (takenOver.includes(actor)) sim.advanceTo(sim.deadline('turn')!.deadlineAt)
      else {
        if (!sim.looked(actor)) sim.request({ type: 'look', playerId: actor })
        const o = sim.options(actor)
        const action = o.call !== null ? { kind: 'call' } : o.bet ? { kind: 'bet', total: o.bet.min } : { kind: 'fold' }
        sim.request({ type: 'act', playerId: actor, action })
      }
    } else { sim.now = sim.nextAt()!; sim.settle() }
  }
}

scenario('8. Прозорецът за Свара: решение на бота, връщане и пропускане', () => {
  const build = (seed: number) => {
    // ties = 1: всяко раздаване е равенство (четвъртият играч е по-нисък и остава извън).
    return new Sim({ players: 4, seed, ties: 1 })
  }
  let sim: Sim | null = null
  let candidates: string[] = []
  let bot = ''
  for (let seed = 1; seed < 60 && !bot; seed++) {
    const attempt = build(seed)
    attempt.until(() => attempt.turn() !== null)
    // Заместваме един играч и стигаме до прозорец, в който той е кандидат.
    const first = attempt.turn()!
    toSvaraWindow(attempt, [first])
    if (attempt.state.round?.kind !== 'svara-joining') continue
    const view = engine.describeSvaraLifecycle(attempt.state)
    if (view.joining!.undecided.includes(first)) { sim = attempt; candidates = view.joining!.undecided; bot = first }
  }
  check('има прозорец с кандидат, управляван от бота', !!sim, candidates)
  if (!sim) return
  const joinWindow = sim.deadline('svara-joining')!
  const pending = sim.deadline('bot-action')!
  check('срокът на прозореца е непроменен, а ботът решава след 1–2 s',
    joinWindow.deadlineAt - sim.now === 15_000 && pending.playerId === bot && pending.deadlineAt - sim.now >= 1000 && pending.deadlineAt - sim.now <= 2000)
  const snapshot = sim.state
  const roundId = sim.state.round!.roundId
  const join = { type: 'bot-act', playerId: bot, roundId, actionVersion: 0, botMoves: 0 }
  const env = { now: sim.now, rulesVersion: 2 as const }
  const joined = engine.applySvaraMatchCommand(snapshot, { ...join, commandId: 'j', decision: { kind: 'svara-join' } } as never, env).state
  check('ботът може да се включи (платена такса, права върху банката)', (joined.round as any).joiners.includes(bot) && joined.stacks[bot]! < snapshot.stacks[bot]!)
  check('второ решение за същата възможност се отказва', errorOf(() => engine.applySvaraMatchCommand(joined, { ...join, commandId: 'j2', decision: { kind: 'svara-join' } } as never, env)) === 'not-allowed')
  const declined = engine.applySvaraMatchCommand(snapshot, { ...join, commandId: 'd', decision: { kind: 'svara-decline' } } as never, env).state
  check('ботът може да откаже', (declined.round as any).declined.includes(bot))

  sim.advance(500)
  check('връщане в прозореца', sim.request({ type: 'request-return', playerId: bot }) === 'ok')
  check('неизпълненото решение на бота отпада; прозорецът не се удължава',
    !sim.deadline('bot-action') && sim.deadline('svara-joining')!.deadlineAt === joinWindow.deadlineAt, sim.deadlines)
  check('и ботът вече не може да реши вместо него', sim.request({ ...join, decision: { kind: 'svara-join' } }) === 'not-allowed')
  sim.decide = null
  sim.advanceTo(joinWindow.deadlineAt)
  check('пропуснатият прозорец не активира бота (R5)', !sim.controlled(bot), sim.state.botControlled)

  let draws = 0
  const late = planSvaraDeadlines(snapshot, 1, [], 0, 0, () => { draws++; return 0.999999 })
  check('забавянето е в [1000, 2000]', late.deadlines.find((d) => d.kind === 'bot-action')!.deadlineAt === 2000 && draws === 1)
  const early = planSvaraDeadlines(snapshot, 1, [], 0, 0, () => 0)
  check('долна граница 1000', early.deadlines.find((d) => d.kind === 'bot-action')!.deadlineAt === 1000)
})

scenario('9. Прозорецът „Покажи/Скрий“: без бот; върнатият ползва оставащото време', () => {
  const build = (seed: number) => {
    const sim = new Sim({ players: 2, seed })
    const winner = sim.takeOver()
    // Другият пасува → заместеният печели раздаването.
    sim.decide = (s, id) => {
      if (!s.looked(id)) return { kind: 'look' }
      const o = s.options(id)
      return { kind: 'act', action: o.bet ? { kind: 'bet', total: o.bet.min } : { kind: 'call' } }
    }
    sim.until(() => sim.turn() !== null && sim.turn() !== winner)
    sim.request({ type: 'act', playerId: sim.turn()!, action: { kind: 'fold' } })
    return { sim, winner }
  }
  const { sim, winner } = build(7)
  check('заместеният е победител в раздаването', sim.state.round?.kind === 'reveal-choice' && (sim.state.round as any).winnerId === winner && sim.controlled(winner), sim.state.round?.kind)
  const choice = sim.deadline('reveal-choice')!
  check('ботът няма решение за „Покажи/Скрий“', !sim.deadline('bot-action') && choice.deadlineAt - sim.now === 5000, sim.deadlines)
  check('заместеният не може сам да покаже', sim.request({ type: 'reveal-cards', playerId: winner }) === 'player-bot-controlled')
  sim.advance(2000)
  sim.request({ type: 'request-return', playerId: winner })
  check('след връщане остава само остатъкът от прозореца', sim.deadline('reveal-choice')!.deadlineAt === choice.deadlineAt)
  check('и той може да покаже картите', sim.request({ type: 'reveal-cards', playerId: winner }) === 'ok')

  const silent = build(7)
  silent.sim.advanceTo(silent.sim.deadline('reveal-choice')!.deadlineAt)
  check('без връщане прозорецът просто изтича (скрити карти)', silent.sim.state.round?.kind !== 'reveal-choice' && silent.sim.controlled(silent.winner))
})

// ── 5. Атомарност (R20) ─────────────────────────────────────────────────────

scenario('10. Човек и бот за една възможност: приема се точно едно действие', () => {
  const setup = () => {
    const sim = new Sim({ seed: 13 })
    const actor = sim.takeOver()
    sim.decide = (s, id) => ({ kind: 'act', action: s.options(id).noBet ? { kind: 'no-bet' } : { kind: 'fold' } })
    sim.request({ type: 'request-return', playerId: actor })
    const planned = sim.deadline('bot-action')!
    const turn = sim.state.botTurn!
    const botCommand = { type: 'bot-act', playerId: actor, roundId: turn.roundId, actionVersion: turn.actionVersion, botMoves: turn.botMoves, decision: { kind: 'act', action: { kind: 'fold' } } }
    return { sim, actor, planned, botCommand }
  }
  const early = setup()
  early.sim.advanceTo(early.planned.deadlineAt - 1)
  check('човекът преди срока: приет', early.sim.request({ type: 'act', playerId: early.actor, action: { kind: 'fold' } }) === 'ok')
  check('ботът за същата възможност след него: отказан', early.sim.request(early.botCommand) === 'not-allowed')
  check('приет е само ходът на човека', early.sim.log.filter((e) => (e.command.type === 'act' || e.command.type === 'bot-act') && e.command.playerId === early.actor).map((e) => e.command.type).join() === 'act')

  const late = setup()
  late.sim.now = late.planned.deadlineAt // заявката идва точно на срока, преди таймерът да е стрелял
  check('човекът на/след срока: сървърът изпълнява бота и отказва човека', late.sim.request({ type: 'act', playerId: late.actor, action: { kind: 'fold' } }) !== 'ok')
  check('приет е само ходът на бота', late.sim.log.filter((e) => (e.command.type === 'act' || e.command.type === 'bot-act') && e.command.playerId === late.actor).map((e) => e.command.type).join() === 'bot-act')
  check('без удължаване: изпълнен точно в планирания момент', late.sim.log.find((e) => e.command.type === 'bot-act')!.at === late.planned.deadlineAt)

  // Само engine: двата реда за едно и също състояние.
  const raw = setup()
  const state = raw.sim.state
  const env = { now: raw.sim.now }
  const afterBot = engine.applySvaraMatchCommand(state, { ...raw.botCommand, commandId: 'b1' } as never, env).state
  const duplicate = engine.applySvaraMatchCommand(afterBot, { ...raw.botCommand, commandId: 'b1' } as never, env)
  check('повторена същата команда на бота е duplicate', duplicate.status === 'duplicate' && duplicate.state === afterBot)
  check('нова команда на бота за същата възможност се отказва', errorOf(() => engine.applySvaraMatchCommand(afterBot, { ...raw.botCommand, commandId: 'b2' } as never, env)) === 'not-allowed')
  check('човекът след бота се отказва (ходът вече е изигран)', errorOf(() => engine.applySvaraMatchCommand(afterBot, { type: 'act', commandId: 'h1', playerId: raw.actor, action: { kind: 'fold' } }, env)) !== null)

  // Последователни законни действия не се блокират: човек поглежда → бот залага.
  const mixed = setup()
  check('човекът поглежда', mixed.sim.request({ type: 'look', playerId: mixed.actor }) === 'ok')
  check('ботът за същия ход вече не може да „поглежда“', mixed.sim.request({ ...mixed.botCommand, decision: { kind: 'look' } }) === 'not-allowed')
  mixed.sim.advanceTo(mixed.planned.deadlineAt)
  check('но залага в планирания момент', mixed.sim.turn() !== mixed.actor && mixed.sim.log.some((e) => e.command.type === 'bot-act' && e.at === mixed.planned.deadlineAt))
})

// ── 6. Изход (чиповете и паузата — Етап 2; подробно в checkSvaraBotLeaveStage2.ts) ──

scenario('11. Напускане: заместеният може да излезе; следите на бота се изчистват', () => {
  const sim = new Sim({ players: 3, seed: 5 })
  const actor = sim.takeOver()
  check('изход на заместен на ход е позволен', sim.request({ type: 'exit', playerId: actor }) === 'ok')
  check('няма заместен и стар ход на бота за него', !sim.controlled(actor) && sim.state.botTurn?.playerId !== actor && !sim.deadlines.some((d) => d.kind === 'bot-action' && d.playerId === actor))
  check('напусналият не може да се върне', sim.request({ type: 'request-return', playerId: actor }) === 'not-allowed')
  const off = new Sim({ players: 3, seed: 5 })
  const taken = off.takeOver()
  const other = off.ids.find((id) => id !== taken)!
  const before = off.deadline('bot-action')!
  const exitedAt = off.now
  check('изход на друг играч е приет', off.request({ type: 'exit', playerId: other }) === 'ok')
  const still = off.deadline('bot-action')
  const pause = off.deadline('exit-pause')
  // Етап 2: напускането с чипове спира всички срокове за двете секунди на паузата — остава точно оставащото време.
  check('изход на друг играч запазва оставащото време до хода на бота',
    !!pause && !!still && still.deadlineAt - pause.deadlineAt === before.deadlineAt - exitedAt, { before, still, pause })
})

// ── 7. Случайни мачове ──────────────────────────────────────────────────────

scenario('12. Случайни мачове: винаги има следваща стъпка и всеки мач завършва с победител', () => {
  const total = Number(process.env.SVARA_STAGE1_FUZZ ?? 400)
  const kinds = new Map<string, number>()
  const stats = { takeovers: 0, returns: 0, humanMoves: 0, exits: 0, botTurns: 0, windows: 0 }
  const problems: string[] = []
  let finished = 0
  let allBots = 0
  for (let seed = 1; seed <= total; seed++) {
    const random = mulberry32(seed * 7919)
    const players = 2 + (seed % 3)
    // Всеки пети мач: никой не пипа нищо — ботовете трябва да го доиграят.
    const idle = seed % 5 === 0
    try {
      const sim = new Sim({ players, seed, ties: 0.25, turnSeconds: ([15, 20, 30] as const)[seed % 3] })
      let steps = 0
      for (; steps < 20_000 && sim.state.phase === 'in-progress'; steps++) {
        const next = sim.nextAt()
        if (next === null) throw new Error(`stall: round=${sim.state.round?.kind ?? null} controlled=${sim.state.botControlled}`)
        if (sim.deadline('svara-joining') && sim.deadline('bot-action')) stats.windows++
        const roll = idle ? 1 : random()
        const seated = sim.state.seats.filter((id) => sim.state.status[id] === 'active')
        const pick = seated[Math.floor(random() * seated.length)]!
        const at = sim.now + Math.floor(random() * Math.max(1, next - sim.now))
        if (roll < 0.04) { sim.now = at; if (sim.request({ type: 'request-return', playerId: pick }) === 'ok') stats.returns++ }
        else if (roll < 0.042 && steps > 20) { sim.now = at; if (sim.request({ type: 'exit', playerId: pick }) === 'ok') stats.exits++ }
        else if (roll < 0.40) {
          const actor = sim.turn()
          if (actor && !sim.controlled(actor)) {
            sim.now = at
            if (!sim.looked(actor) && random() < 0.5) sim.request({ type: 'look', playerId: actor })
            else {
              const actions = sim.legalActions(actor, random)
              if (sim.request({ type: 'act', playerId: actor, action: actions[Math.floor(random() * actions.length)]! }) === 'ok') stats.humanMoves++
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
      for (const entry of sim.log) {
        const command = entry.command
        if (command.type === 'turn-timeout') stats.takeovers++
        if (command.type !== 'bot-act') continue
        stats.botTurns++
        const kind = command.decision.kind === 'act' ? command.decision.action.kind : command.decision.kind
        kinds.set(kind, (kinds.get(kind) ?? 0) + 1)
      }
      if (sim.state.phase !== 'finished' || !sim.state.winnerId) throw new Error(`not finished after ${steps} steps: ${sim.state.phase} round=${sim.state.round?.kind ?? null}`)
      if (sim.state.botControlled!.length !== 0 || sim.state.botTurn !== null || sim.deadlines.length !== 0) throw new Error('bot state or deadlines left after the end')
      engine.assertSvaraMatchInvariants(sim.state)
      finished++
      if (idle) allBots++
    } catch (error) {
      problems.push(`seed ${seed}: ${String((error as Error)?.message ?? error)}`)
    }
  }
  console.log('  статистика:', JSON.stringify(stats), 'ходове на бота по вид:', JSON.stringify(Object.fromEntries(kinds)))
  check(`всичките ${total} мача завършиха с победител (инвариантите се проверяват след всяка команда)`, finished === total && problems.length === 0, problems.slice(0, 5))
  check('мачовете без нито едно човешко действие се доиграват от ботовете', allBots === Math.floor(total / 5), allBots)
  // 'stay-blind' не се достига при действащите правила (платеното затваря тъмната фаза) — виж сценарий 3.
  for (const kind of ['look', 'fold', 'call', 'bet', 'blind-bet', 'all-in', 'no-bet', 'svara-join', 'svara-decline']) {
    check(`ботът е изпълнявал '${kind}'`, (kinds.get(kind) ?? 0) > 0)
  }
  check('имаше поемания, връщания, човешки ходове, изходи и решения на бот в прозорец',
    stats.takeovers > 0 && stats.returns > 0 && stats.humanMoves > 0 && stats.exits > 0 && stats.windows > 0, stats)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

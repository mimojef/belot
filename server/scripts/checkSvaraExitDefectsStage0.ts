/**
 * checkSvaraExitDefectsStage0.ts — регресионни тестове за трите дефекта при
 * изход от мач на „Свара“ (Етап 0, docs/svara-bot-takeover-architecture.md):
 *   D1 — вече определеният победител излиза в прозореца „Покажи/Скрий“;
 *   D2 — вече определеният победител излиза по време на показването на картите;
 *   D3 — изход на равен по време на показването при заключени основни/странични
 *        банки (остаряла препратка в nextRound.potIds → заседнал мач);
 * плюс: победа в раздаване ≠ победа в мача, вече записани (заседнали) записи,
 * рестарт, пари, чипове и случайни мачове с изходи. Само временни бази.
 *
 * Пускане: npx tsx scripts/checkSvaraExitDefectsStage0.ts
 *   SVARA_STAGE0_FUZZ=<брой случайни мачове> (по подразбиране 60)
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraEconomyStore } from '../src/db/svaraEconomyStore.js'
import { createSvaraMatchSnapshotStore } from '../src/db/svaraMatchSnapshotStore.js'
import { createSvaraLobby } from '../src/games/svara/createSvaraLobby.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { setSvaraPublicAccessProvider } from '../src/games/svara/svaraAccess.js'
import * as engine from '../src/games/svara/engine/index.js'
import type { SvaraClock } from '../src/games/svara/runtime/createSvaraLifecycle.js'

let passed = 0
let failed = 0
function check(label: string, condition: boolean, detail?: unknown): void {
  if (condition) { passed++; console.log(`  PASS  ${label}`) }
  else { failed++; console.log(`  FAIL  ${label}${detail === undefined ? '' : ` — ${JSON.stringify(detail).slice(0, 700)}`}`) }
}
/** Един сценарий не бива да спира останалите (напр. при заседнал мач командата хвърля). */
async function scenario(label: string, run: () => Promise<void>): Promise<void> {
  try { await run() } catch (error) { check(`${label}: сценарият приключи без изключение`, false, String((error as Error)?.message ?? error)) }
}

class Clock implements SvaraClock {
  constructor(public time = 1_800_000_000_000) {}
  jobs: Array<{ at: number; active: boolean; callback: () => void }> = []
  now = () => this.time
  schedule = (callback: () => void, delay: number) => { const job = { at: this.time + delay, active: true, callback }; this.jobs.push(job); return () => { job.active = false } }
  defer = (callback: () => void) => this.schedule(callback, 0)
  advance(ms: number) {
    const end = this.time + ms
    for (let count = 0; count < 20_000; count++) {
      const job = this.jobs.filter((j) => j.active && j.at <= end).sort((a, b) => a.at - b.at)[0]
      if (!job) break
      this.time = job.at; job.active = false; job.callback()
    }
    this.jobs = this.jobs.filter((j) => j.active)
    this.time = end
  }
}

process.env.SVARA_TEST_ENABLED = '1'
setSvaraPublicAccessProvider(() => true)

const START = 1_000_000
const FEE = 5000
/** Награда при 20% комисиона и вход 5000. */
const PRIZE: Record<number, number> = { 2: 8000, 3: 12000, 4: 16000 }
const H34 = '7S 7H 7D'
const TIE1 = 'AC KH QD', TIE2 = 'AH KD QC', TIE3 = 'AD KC QH'
const LOW = '9C 8S JD', LOW2 = '9S 8C JH'

const tempDirs: string[] = []
const closers: Array<() => void> = []
async function createDatabase(ids: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'svara-stage0-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'svara.sqlite')
  await ensureServerDatabaseReady({ databaseFilePathOverride: dbPath })
  const raw = new DatabaseSync(dbPath)
  for (const id of ids) {
    raw.prepare('INSERT INTO profiles (profile_id, display_name, normalized_display_name) VALUES (?, ?, ?)').run(id, id, id)
    raw.prepare('INSERT INTO profile_wallets (profile_id, yellow_coins_balance) VALUES (?, ?)').run(id, START)
  }
  const economy = await createSvaraEconomyStore(dbPath)
  const snapshots = await createSvaraMatchSnapshotStore(dbPath)
  let closed = false
  const close = () => { if (closed) return; closed = true; economy.close(); snapshots.close(); raw.close() }
  closers.push(close)
  return { raw, economy, snapshots, close }
}
type Database = Awaited<ReturnType<typeof createDatabase>>

/** Стойности за nextInt, с които разбъркването дава точно target. */
function shuffleInts(target: readonly string[]): number[] {
  const current = engine.SVARA_ORDERED_DECK.map(engine.svaraCardCode) as string[]
  const out: number[] = []
  for (let i = current.length - 1; i > 0; i -= 1) {
    const j = current.indexOf(target[i]!)
    out.push(j)
    ;[current[i], current[j]] = [current[j]!, current[i]!]
  }
  return out
}
function deckFor(order: readonly string[], hands: Record<string, string>): string[] {
  return engine.buildSvaraDeckForHands(order as string[], hands as never).map(engine.svaraCardCode) as string[]
}

type Deals = { dealer: number; first: Record<string, string>; second?: { order: string[]; hands: Record<string, string> } }

/** Маса върху дадена база; lobby се подменя при „рестарт“. */
function createHarness(db: Database, ids: readonly string[], clock: Clock, random?: { nextInt(max: number): number }) {
  const errors: string[] = []
  const frames = new Map<string, any[]>()
  const lobbyDeps = {
    clock, hasOtherGameCommitment: () => false,
    onError: (e: any) => errors.push(`${e?.code ?? e?.name}: ${e?.message}`),
    svaraConfig: db.economy, paidEconomy: db.economy, getProfileRole: () => 'player',
  }
  const attach = (lobby: ReturnType<typeof createSvaraLobby>) => {
    for (const id of ids) {
      frames.set(id, [])
      lobby.attachConnection(id, { profileId: id, getSession: () => ({ account: { role: 'player' }, profile: { profileId: id } }), send: (f: any) => frames.get(id)!.push(typeof f === 'string' ? JSON.parse(f) : f) } as never)
    }
  }
  const runtime = createSvaraMatchRuntime({ persistence: db.snapshots, now: clock.now, ...(random ? { random } : {}) } as never)
  let lobby = createSvaraLobby({ runtime, ...lobbyDeps } as never)
  attach(lobby)
  let matchId = ''

  const send = (id: string, message: Record<string, unknown>) => {
    frames.set(id, [])
    lobby.handle(id, { requestId: randomUUID(), ...message } as never)
    return frames.get(id)!
  }
  const row = () => db.raw.prepare('SELECT revision, snapshot_json AS s FROM svara_match_snapshots WHERE match_id = ?').get(matchId) as { revision: number; s: string }
  const state = (): any => JSON.parse(row().s).state
  const tryCommand = (id: string, command: Record<string, unknown>) => {
    const out = send(id, { type: 'submit_svara_command', matchId, commandId: randomUUID(), expectedRevision: row().revision, command })
    return out.find((f) => f.type === 'svara_command_result' || f.type === 'svara_lobby_error')
  }
  const command = (id: string, cmd: Record<string, unknown>) => {
    const result = tryCommand(id, cmd)
    if (result?.status !== 'applied') throw new Error(`command ${JSON.stringify(cmd)} by ${id}: ${JSON.stringify(result)}`)
  }
  const betting = () => { const s = state(); return (s.round?.kind === 'ordinary' || s.round?.kind === 'svara') && !s.round.dealing ? s.round : null }
  const until = (predicate: (s: any) => boolean, limit = 5 * 60_000) => {
    for (let t = 0; t < limit; t += 250) { if (predicate(state())) return; clock.advance(250) }
    if (!predicate(state())) throw new Error(`condition not reached; round=${state().round?.kind ?? null} phase=${state().phase}`)
  }
  /** Играе мача докрай: на ход — поглежда и ол-ин / плащане / отказ. Никой не става отсъстващ. */
  const playOut = (limit = 10 * 60_000) => {
    for (let t = 0; t < limit && state().phase === 'in-progress'; t += 250) {
      const round = betting()
      const actor = round?.betting?.toAct
      if (actor) {
        if (!round.betting.looked.includes(actor)) tryCommand(actor, { type: 'look' })
        for (const action of [{ kind: 'all-in' }, { kind: 'call' }, { kind: 'fold' }]) {
          if (tryCommand(actor, { type: 'act', action })?.status === 'applied') break
        }
      }
      clock.advance(250)
    }
  }
  const harness = {
    errors, ids, clock, db,
    get matchId() { return matchId },
    set matchId(value: string) { matchId = value },
    get lobby() { return lobby },
    runtime, send, row, state, tryCommand, command, betting, until, playOut,
    create(capacity: number) {
      const created = send(ids[0]!, { type: 'create_svara_table', capacity, entryFee: FEE, entryPercent: 1, startMode: 'auto' }).find((f) => f.type === 'svara_table_updated')
      matchId = created.table.matchId
      for (const id of ids.slice(1)) send(id, { type: 'join_svara_table', matchId })
    },
    leave: (id: string) => send(id, { type: 'leave_svara_table', matchId }),
    /** Рестарт: нов lobby и runtime само от SQLite. */
    restart() {
      lobby.shutdown()
      clock.jobs = []
      lobby = createSvaraLobby({ persistence: db.snapshots, ...lobbyDeps } as never)
      const recovery = lobby.initializeRecovery()
      attach(lobby)
      return recovery
    },
    finance: () => db.economy.getFinance(matchId) as any,
    coinDelta: () => Object.fromEntries(ids.map((id) => [id, (db.raw.prepare('SELECT yellow_coins_balance AS b FROM profile_wallets WHERE profile_id = ?').get(id) as any).b - START])),
    payoutRows: () => (db.raw.prepare("SELECT COUNT(*) AS n FROM svara_match_economy_ledger WHERE entry_type = 'svara_winner_payout' AND match_id = ?").get((db.economy.getFinance(matchId) as any).ledgerScope ?? matchId) as { n: number }).n,
    inAdminPanel: () => db.economy.listHeldCases().held.some((c: any) => c.matchId === matchId),
    /** Пълната проверка при рестарт (структура + инварианти) върху записания snapshot. */
    loadable(): string {
      try { db.snapshots.load(matchId); return 'ok' } catch (error) { return String((error as { code?: string }).code ?? error) }
    },
  }
  return harness
}
type Harness = ReturnType<typeof createHarness>

async function table(players: number, deals?: Deals): Promise<Harness> {
  const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
  const db = await createDatabase(ids)
  const queue: number[] = []
  if (deals) {
    const order = ids.map((_, i) => ids[(deals.dealer + 1 + i) % players]!)
    queue.push(deals.dealer, ...shuffleInts(deckFor(order, deals.first)))
    if (deals.second) queue.push(...shuffleInts(deckFor(deals.second.order, deals.second.hands)))
  }
  const random = { nextInt: (max: number) => (queue.length ? queue.shift()! : Math.floor(Math.random() * max)) }
  const harness = createHarness(db, ids, new Clock(), random)
  harness.create(players)
  harness.until(() => harness.betting() !== null)
  return harness
}

const chipsBalanced = (s: any) => Object.values(s.stacks as Record<string, number>).reduce((a, b) => a + b, 0)
  + s.lockedPots.reduce((a: number, p: any) => a + p.amount, 0) + s.carried.reduce((a: number, p: any) => a + p.amount, 0)
  + s.removedChips + (s.round?.contributions ? (Object.values(s.round.contributions as Record<string, number>).reduce((a, b) => a + b, 0) + (s.round.deadMoney ?? 0)) : 0) === s.totalChips

/** Мачът е приключил с точно този победител (или какъвто и да е при null), платен веднъж. */
function checkPaid(label: string, t: Harness, expectedWinner: string | null): void {
  const s = t.state(), finance = t.finance(), winner = expectedWinner ?? s.winnerId, delta = t.coinDelta()
  check(`${label}: мачът е приключил, победител ${expectedWinner ?? 'има'}`, s.phase === 'finished' && s.winnerId !== null && s.winnerId === winner, { phase: s.phase, round: s.round?.kind, winnerId: s.winnerId, finishReason: s.finishReason, errors: [...new Set(t.errors)].slice(0, 3) })
  check(`${label}: наградата е изплатена, нищо не е задържано`, finance?.status === 'paid' && finance?.winnerProfileId === winner && !t.inAdminPanel(), { status: finance?.status, held: finance?.heldReason })
  check(`${label}: точно едно изплащане и точни жълтици`, t.payoutRows() === 1 && t.ids.every((id) => delta[id] === (id === winner ? PRIZE[t.ids.length]! - FEE : -FEE)), { delta, payouts: t.payoutRows() })
  check(`${label}: чиповете са запазени, без отворени банки`, chipsBalanced(s) && s.lockedPots.length === 0 && s.carried.length === 0 && s.round === null && t.loadable() === 'ok', { loadable: t.loadable() })
}

/** Повторен изход и рестарт след края не плащат и не променят нищо. */
function checkNoSecondPayout(label: string, t: Harness, winner: string): void {
  const before = JSON.stringify([t.coinDelta(), t.row().s])
  t.leave(winner); t.leave(winner)
  t.db.economy.settleMatch(t.matchId, winner)
  t.restart()
  t.clock.advance(60_000)
  check(`${label}: повторен изход, повторно уреждане и рестарт — без втора награда`, JSON.stringify([t.coinDelta(), t.row().s]) === before && t.payoutRows() === 1)
}

const act = (t: Harness, id: string, kind: string, total?: number) => {
  t.command(id, { type: 'act', action: total === undefined ? { kind } : { kind, total } })
}
const lookAndAct = (t: Harness, id: string, kind: string, total?: number) => {
  t.command(id, { type: 'look' })
  act(t, id, kind, total)
}

// ═══ D1: изход на вече определения победител в прозореца „Покажи/Скрий“ ═════
console.log('\nD1 — прозорец „Покажи/Скрий“')

for (const players of [2, 3, 4]) {
  const winner = `p${players}`
  for (const decision of ['pending', 'revealed'] as const) {
    const label = `D1 ${players}p (${decision})`
    await scenario(label, async () => {
      const t = await table(players)
      for (let i = 1; i < players; i++) t.leave(`p${i}`)
      check(`${label}: преди изхода — прозорец за показване на ${winner}`, t.state().round?.kind === 'reveal-choice' && t.state().round.winnerId === winner, t.state().round?.kind)
      if (decision === 'revealed') t.command(winner, { type: 'reveal-cards' })
      const before = t.state()
      t.leave(winner)
      const after = t.state()
      check(`${label}: изходът на победителя не изгаря чиповете му`, after.stacks[winner] === before.stacks[winner] && after.removedChips === before.removedChips, { before: before.stacks, after: after.stacks })
      check(`${label}: победителят е напуснал`, after.status[winner] === 'exited', after.status)
      check(`${label}: раздаването е в историята`, after.history.length === before.history.length + 1)
      t.clock.advance(60_000)
      checkPaid(label, t, winner)
      checkNoSecondPayout(label, t, winner)
    })
  }
}

await scenario('D1 контрола', async () => {
  const t = await table(2)
  t.leave('p1'); t.clock.advance(60_000)
  checkPaid('D1 контрола (победителят остава)', t, 'p2')
  check('D1 контрола: победителят остава активен', t.state().status.p2 === 'active')
})

await scenario('D1 рестарт', async () => {
  const t = await table(2)
  t.leave('p1')
  check('D1 рестарт в прозореца: възстановяването е успешно', t.restart() === 'ready')
  t.leave('p2'); t.clock.advance(60_000)
  checkPaid('D1 след рестарт в прозореца', t, 'p2')
})

// ═══ D2: изход на вече определения победител при показването на картите ══════
console.log('\nD2 — показване на картите')

const ALLIN_HANDS = [
  { p1: H34, p2: LOW },
  { p1: H34, p2: LOW, p3: LOW2 },
  { p1: H34, p2: LOW, p3: LOW2, p4: '9D 8H JS' },
]
async function allInShowdown(players: number): Promise<Harness> {
  const t = await table(players, { dealer: players - 1, first: ALLIN_HANDS[players - 2]! })
  lookAndAct(t, 'p1', 'all-in')
  for (let i = 2; i <= players; i++) lookAndAct(t, `p${i}`, 'call')
  return t
}

for (const players of [2, 3, 4]) {
  for (const phase of ['showdown', 'payout'] as const) {
    const label = `D2 ${players}p (${phase})`
    await scenario(label, async () => {
      const t = await allInShowdown(players)
      t.until((s) => s.round?.kind === 'showdown-display' && s.round.phase === phase)
      const before = t.state()
      t.leave('p1')
      const after = t.state()
      check(`${label}: изходът на победителя не изгаря чиповете му`, after.stacks.p1 === before.stacks.p1 && after.stacks.p1 === after.totalChips && after.removedChips === 0, { stacks: after.stacks, removed: after.removedChips })
      t.clock.advance(60_000)
      checkPaid(label, t, 'p1')
      checkNoSecondPayout(label, t, 'p1')
    })
  }
}

await scenario('D2 загубилият излиза', async () => {
  const t = await allInShowdown(2)
  t.leave('p2'); t.clock.advance(60_000)
  checkPaid('D2 контрола (излиза загубилият)', t, 'p1')
})

await scenario('D2 рестарт', async () => {
  const t = await allInShowdown(3)
  check('D2 рестарт по време на показването: успешно', t.restart() === 'ready')
  t.leave('p1'); t.clock.advance(60_000)
  checkPaid('D2 след рестарт по време на показването', t, 'p1')
})

// ═══ Победа в раздаването ≠ победа в мача (поведението е непроменено) ═══════
console.log('\nПобеда в раздаване, когато мачът НЕ е решен')

await scenario('H1', async () => {
  const t = await table(2, { dealer: 1, first: { p1: H34, p2: LOW } })
  lookAndAct(t, 'p1', 'bet', 90); lookAndAct(t, 'p2', 'call')
  const stack = t.state().stacks.p1
  check('H1: p1 печели ръката, p2 още има чипове', t.state().round?.kind === 'showdown-display' && t.state().stacks.p2 > 0)
  t.leave('p1')
  check('H1: изход → свободните чипове на p1 излизат от играта', t.state().stacks.p1 === 0 && t.state().removedChips === stack)
  t.clock.advance(60_000)
  checkPaid('H1: победител е останалият', t, 'p2')
})

await scenario('H2', async () => {
  const t = await table(2, { dealer: 1, first: { p1: H34, p2: LOW } })
  lookAndAct(t, 'p1', 'bet', 90); lookAndAct(t, 'p2', 'fold')
  check('H2: „Покажи/Скрий“ за p1, p2 още има чипове', t.state().round?.kind === 'reveal-choice' && t.state().stacks.p2 > 0, t.state().round?.kind)
  t.leave('p1'); t.clock.advance(60_000)
  checkPaid('H2: ръката не е мач — печели останалият', t, 'p2')
})

await scenario('H3', async () => {
  const t = await table(2, { dealer: 1, first: { p1: TIE1, p2: TIE2 } })
  lookAndAct(t, 'p1', 'all-in'); lookAndAct(t, 'p2', 'call')
  check('H3: равенство → заключена банка', t.state().lockedPots.length === 1)
  t.leave('p1'); t.clock.advance(60_000)
  checkPaid('H3: банката отива при единствения правоимащ', t, 'p2')
})

await scenario('H4', async () => {
  const t = await table(3, { dealer: 2, first: { p1: H34, p2: LOW, p3: LOW2 } })
  lookAndAct(t, 'p1', 'bet', 90); lookAndAct(t, 'p2', 'call'); lookAndAct(t, 'p3', 'call')
  t.leave('p1')
  t.clock.advance(12_000)
  check('H4: трима, двама остават с чипове → мачът продължава', t.state().phase === 'in-progress' && t.state().winnerId === null && t.state().status.p1 === 'exited')
  t.playOut()
  check('H4: напусналият не става победител', t.state().winnerId !== 'p1' && t.state().winnerId !== null)
  checkPaid('H4', t, null)
})

await scenario('H5', async () => {
  // Отсъстващ победител: правилата за отсъствие не се променят в Етап 0.
  const t = await allInShowdown(2)
  t.runtime.executeSystemCommand(t.matchId, 'h5-absent', { type: 'set-absent', playerId: 'p1', absent: true })
  t.leave('p1'); t.clock.advance(60_000)
  check('H5: отсъстващ „победител“ — поведението е като досега (без победител, задържано)', t.state().winnerId === null && t.finance()?.status === 'held' && t.payoutRows() === 0, { winnerId: t.state().winnerId, status: t.finance()?.status })
})

// ═══ D3: изход на равен при заключени основни/странични банки ═══════════════
console.log('\nD3 — заключени банки по време на показването')

const P0 = 'deal-3:pot-0:locked'
const P1 = 'deal-3:pot-1:locked'

/** Раздаване 1 прави неравни стекове; раздаване 2 е с ол-ин (основна + странична банка). */
async function allInTie(players: 3 | 4, hands: Record<string, string>): Promise<Harness> {
  const first = players === 3 ? { p1: H34, p2: LOW } : { p1: H34, p2: LOW, p3: LOW2, p4: '9D 8H JS' }
  const order = players === 3 ? ['p2', 'p3', 'p1'] : ['p2', 'p3', 'p4', 'p1']
  const t = await table(players, { dealer: players - 1, first, second: { order, hands } })
  lookAndAct(t, 'p1', 'bet', 90)
  lookAndAct(t, 'p2', 'call')
  for (let i = 3; i <= players; i++) lookAndAct(t, `p${i}`, 'fold')
  t.until((s) => s.history.length === 1 && t.betting() !== null)
  for (const id of order.slice(0, -1)) lookAndAct(t, id, 'all-in')
  lookAndAct(t, order.at(-1)!, 'call')
  return t
}

type PotCase = {
  name: string
  players: 3 | 4
  hands: Record<string, string>
  pots: Record<string, string[]>
  leavers: string[]
  /** Очаквани банки след изхода: правоимащите, които остават заключени. */
  keeps: Record<string, string[]>
  /** Банки, присъдени веднага на единствения останал правоимащ. */
  awards: Record<string, string>
}
const X3 = { p2: H34, p3: TIE1, p1: TIE2 }
const Y3 = { p2: LOW, p3: TIE1, p1: TIE2 }
const Z3 = { p2: TIE3, p3: TIE1, p1: TIE2 }
const POT_CASES: PotCase[] = [
  { name: '3p странична равна, излиза p3', players: 3, hands: X3, pots: { [P1]: ['p1', 'p3'] }, leavers: ['p3'], keeps: {}, awards: { [P1]: 'p1' } },
  { name: '3p странична равна, излиза p1', players: 3, hands: X3, pots: { [P1]: ['p1', 'p3'] }, leavers: ['p1'], keeps: {}, awards: { [P1]: 'p3' } },
  { name: '3p основна и странична равни, излиза p3', players: 3, hands: Y3, pots: { [P0]: ['p1', 'p3'], [P1]: ['p1', 'p3'] }, leavers: ['p3'], keeps: {}, awards: { [P0]: 'p1', [P1]: 'p1' } },
  { name: '3p основна и странична равни, излиза p1', players: 3, hands: Y3, pots: { [P0]: ['p1', 'p3'], [P1]: ['p1', 'p3'] }, leavers: ['p1'], keeps: {}, awards: { [P0]: 'p3', [P1]: 'p3' } },
  { name: '3p тройно равенство, излиза p3 (основната остава спорна)', players: 3, hands: Z3, pots: { [P0]: ['p1', 'p2', 'p3'], [P1]: ['p1', 'p3'] }, leavers: ['p3'], keeps: { [P0]: ['p1', 'p2'] }, awards: { [P1]: 'p1' } },
  { name: '3p тройно равенство, излиза p2 (двете остават спорни)', players: 3, hands: Z3, pots: { [P0]: ['p1', 'p2', 'p3'], [P1]: ['p1', 'p3'] }, leavers: ['p2'], keeps: { [P0]: ['p1', 'p3'], [P1]: ['p1', 'p3'] }, awards: {} },
  { name: '4p странична равна p3/p4, излиза p3', players: 4, hands: { p2: H34, p3: TIE1, p4: TIE2, p1: LOW }, pots: { [P1]: ['p3', 'p4'] }, leavers: ['p3'], keeps: {}, awards: { [P1]: 'p4' } },
  { name: '4p странична равна тройно, излиза p3', players: 4, hands: { p2: H34, p3: TIE1, p4: TIE2, p1: TIE3 }, pots: { [P1]: ['p1', 'p3', 'p4'] }, leavers: ['p3'], keeps: { [P1]: ['p1', 'p4'] }, awards: {} },
  { name: '4p странична равна тройно, излизат p3 и p4', players: 4, hands: { p2: H34, p3: TIE1, p4: TIE2, p1: TIE3 }, pots: { [P1]: ['p1', 'p3', 'p4'] }, leavers: ['p3', 'p4'], keeps: {}, awards: { [P1]: 'p1' } },
  { name: '4p основна и странична равни p3/p4, излиза p4', players: 4, hands: { p2: LOW, p3: TIE1, p4: TIE2, p1: LOW2 }, pots: { [P0]: ['p3', 'p4'], [P1]: ['p3', 'p4'] }, leavers: ['p4'], keeps: {}, awards: { [P0]: 'p3', [P1]: 'p3' } },
]
const lockedRights = (s: any) => Object.fromEntries(s.lockedPots.map((p: any) => [p.potId, [...p.eligible].sort()]))
const sameRights = (a: Record<string, string[]>, b: Record<string, string[]>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort())

for (const testCase of POT_CASES) {
  // При две заключени банки няма какво да се изплаща → няма фаза „payout“.
  for (const variant of testCase.pots[P0] ? (['showdown', 'restart'] as const) : (['showdown', 'payout', 'restart'] as const)) {
    const label = `D3 ${testCase.name} [${variant}]`
    await scenario(label, async () => {
      const t = await allInTie(testCase.players, testCase.hands)
      if (variant === 'payout') t.until((s) => s.round?.kind === 'showdown-display' && s.round.phase === 'payout')
      check(`${label}: преди изхода — очакваните заключени банки`, t.state().round?.kind === 'showdown-display' && sameRights(lockedRights(t.state()), testCase.pots), { round: t.state().round?.kind, rights: lockedRights(t.state()) })
      const amounts = Object.fromEntries(t.state().lockedPots.map((p: any) => [p.potId, p.amount]))
      for (const id of testCase.leavers) t.leave(id)
      const s = t.state()
      check(`${label}: правата на напусналите са премахнати, всяка банка е разрешена правилно`,
        sameRights(lockedRights(s), testCase.keeps) && Object.entries(testCase.awards).every(([potId, playerId]) =>
          s.ledger.some((e: any) => e.type === 'pot-award' && e.from === `locked:${potId}` && e.to === `stack:${playerId}` && e.amount === amounts[potId])),
        { rights: lockedRights(s), awards: s.ledger.filter((e: any) => e.from?.startsWith('locked:')) })
      const refs: string[] = s.round?.nextRound?.potIds ?? s.round?.potIds ?? []
      check(`${label}: без остарели препратки`, JSON.stringify([...refs].sort()) === JSON.stringify(Object.keys(testCase.keeps).sort()), { refs })
      check(`${label}: записът е възстановим`, t.loadable() === 'ok', t.loadable())
      if (variant === 'restart') check(`${label}: възстановяването след рестарт е успешно`, t.restart() === 'ready')
      t.playOut()
      check(`${label}: без грешки в сървъра`, t.errors.length === 0, [...new Set(t.errors)].slice(0, 3))
      checkPaid(label, t, null)
      check(`${label}: напуснал не печели`, !testCase.leavers.includes(t.state().winnerId))
    })
  }
}

await scenario('D3 изчерпано отсъствие', async () => {
  // Същият път (dropLockedRights) при окончателно отпадане за отсъствие.
  const t = await allInTie(3, X3)
  t.runtime.executeSystemCommand(t.matchId, 'abs', { type: 'set-absent', playerId: 'p3', absent: true })
  t.runtime.executeSystemCommand(t.matchId, 'abs-limit', { type: 'absence-limit-expired', playerId: 'p3' })
  check('D3 изчерпано отсъствие по време на показването: без остарели препратки', t.state().round?.nextRound === null && t.loadable() === 'ok', { next: t.state().round?.nextRound, load: t.loadable() })
  t.send('p1', { type: 'request_svara_table_state', matchId: t.matchId })
  t.playOut()
  checkPaid('D3 изчерпано отсъствие', t, null)
})

// ═══ Съвместимост: записи, направени от версия a61fc03d ═════════════════════
console.log('\nЗаписи от преди корекциите')

const legacy = JSON.parse(readFileSync(new URL('./fixtures/svaraStage0LegacySnapshots.json', import.meta.url), 'utf8'))
  .fixtures as Record<string, { matchId: string; clockNow: number; snapshot: any }>

async function restoreFixture(name: string, mutate?: (snapshot: any) => void): Promise<Harness> {
  const fixture = legacy[name]!
  const snapshot = structuredClone(fixture.snapshot)
  mutate?.(snapshot)
  const ids: string[] = snapshot.state.seats
  const db = await createDatabase(ids)
  const collected = db.economy.collectEntries({ matchId: fixture.matchId, entryFee: FEE, participantIds: ids })
  if (!collected.ok) throw new Error(`collect failed: ${collected.code}`)
  db.raw.prepare('INSERT INTO svara_match_snapshots (match_id, format_version, revision, match_status, snapshot_json) VALUES (?, ?, ?, ?, ?)')
    .run(fixture.matchId, snapshot.formatVersion, snapshot.revision, snapshot.state.phase, JSON.stringify(snapshot))
  const t = createHarness(db, ids, new Clock(fixture.clockNow))
  t.matchId = fixture.matchId
  return t
}

for (const name of ['healthyShowdownWithNextRound', 'revealChoiceDecidedWinner', 'showdownDecidedWinner']) {
  await scenario(name, async () => {
    const t = await restoreFixture(name)
    check(`${name}: зарежда се без никаква промяна`, JSON.stringify(t.db.snapshots.load(t.matchId)) === t.row().s)
    check(`${name}: възстановяването е успешно`, t.restart() === 'ready')
  })
}

for (const [name, leaver, winner] of [['revealChoiceDecidedWinner', 'p2', 'p2'], ['showdownDecidedWinner', 'p1', 'p1']] as const) {
  await scenario(name, async () => {
    const t = await restoreFixture(name)
    t.restart()
    t.leave(leaver); t.clock.advance(60_000)
    checkPaid(`стар запис ${name}`, t, winner)
  })
}

await scenario('healthyShowdownWithNextRound изход', async () => {
  const t = await restoreFixture('healthyShowdownWithNextRound')
  t.restart()
  t.leave('p3')
  t.playOut()
  checkPaid('стар запис преди изхода (D3), изход след обновяването', t, null)
})

for (const name of ['stuckAllinSvara', 'stuckShowdownDisplay']) {
  await scenario(name, async () => {
    const t = await restoreFixture(name)
    const stored = t.row().s
    check(`${name}: заседналият запис вече се зарежда`, t.loadable() === 'ok', t.loadable())
    check(`${name}: зареждането не пише в базата`, t.row().s === stored)
    check(`${name}: възстановяването на всички маси е успешно`, t.restart() === 'ready')
    t.playOut()
    check(`${name}: без грешки в сървъра`, t.errors.length === 0, [...new Set(t.errors)].slice(0, 3))
    checkPaid(`${name} (самовъзстановен)`, t, null)
  })
}

for (const [name, corrupt] of [
  ['несъществуваща банка в allin-svara', ['stuckAllinSvara', (s: any) => { s.state.round.potIds = ['deal-9:pot-9:locked'] }]],
  ['несъществуваща банка в nextRound', ['stuckShowdownDisplay', (s: any) => { s.state.round.nextRound.potIds.push('deal-9:pot-9:locked') }]],
] as const) {
  await scenario(name, async () => {
    const t = await restoreFixture(corrupt[0], corrupt[1])
    check(`${name} без следа в ledger-а: записът остава отхвърлен (fail-closed)`, t.loadable() === 'invalid-snapshot', t.loadable())
  })
}

// ═══ Случайни мачове с изходи (без отсъствия) ═══════════════════════════════
console.log('\nСлучайни мачове с изходи')

const FUZZ_MATCHES = Number(process.env.SVARA_STAGE0_FUZZ ?? 60)
const HAND_POOL = [H34, TIE1, TIE2, TIE3, LOW, LOW2, '9D 8H JS']
const DECK_SIZE = engine.SVARA_ORDERED_DECK.length

/** Детерминистичен генератор (mulberry32) — всеки неуспех се повтаря със същия seed. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

await scenario('случайни мачове', async () => {
  const failures: Array<{ seed: number; problem: string }> = []
  const coverage = { matches: 0, exits: 0, exitsInDisplay: 0, decidedWinnerExits: 0, lockedPotExits: 0, svaraDeals: 0, allinSvaraDeals: 0 }
  for (let seed = 1; seed <= FUZZ_MATCHES; seed++) {
    const rand = seeded(seed)
    const pick = <T>(items: readonly T[]) => items[Math.floor(rand() * items.length)]!
    const players = 2 + (seed % 3)
    const ids = Array.from({ length: players }, (_, i) => `p${i + 1}`)
    const db = await createDatabase(ids)
    const queue: number[] = []
    // Ръце от малък набор → чести равенства, т.е. много заключени банки.
    const random = { nextInt: (max: number) => {
      if (!queue.length && max === DECK_SIZE) {
        const pool = [...HAND_POOL]
        const seats = ['a', 'b', 'c', 'd']
        const hands = Object.fromEntries(seats.map((seat) => [seat, pool.splice(Math.floor(rand() * pool.length), 1)[0]!]))
        queue.push(...shuffleInts(deckFor(seats, hands)))
      }
      return queue.length ? queue.shift()! : Math.floor(rand() * max)
    } }
    const t = createHarness(db, ids, new Clock(), random)
    t.create(players)
    let problem = ''
    let checkedRevision = -1
    for (let step = 0; step < 6000 && !problem; step++) {
      const s = t.state()
      if (s.phase !== 'in-progress') break
      const round = s.round
      const inDisplay = round?.kind === 'showdown-display' || round?.kind === 'reveal-choice'
      const present = ids.filter((id) => s.status[id] !== 'exited')
      // Изходите са насочени към най-рисковите моменти: показване при заключена банка.
      const holders = present.filter((id) => s.lockedPots.some((p: any) => p.eligible.includes(id)))
      if (rand() < (inDisplay ? (holders.length ? 0.04 : 0.008) : 0.0008)) {
        const leaver = holders.length && rand() < 0.8 ? pick(holders) : pick(present)
        coverage.exits++
        if (inDisplay) coverage.exitsInDisplay++
        if (s.lockedPots.some((p: any) => p.eligible.includes(leaver))) coverage.lockedPotExits++
        t.leave(leaver)
        const after = t.state()
        if (after.winnerId === leaver) coverage.decidedWinnerExits++
      } else if (t.betting()?.betting.toAct) {
        const actor = t.betting().betting.toAct
        if (rand() < 0.4) t.tryCommand(actor, { type: 'look' })
        const bet = { kind: 'bet', total: 10 + Math.floor(rand() * 250) }
        const actions = [{ kind: 'all-in' }, { kind: 'call' }, { kind: 'call' }, { kind: 'call' }, { kind: 'call' }, { kind: 'fold' }, bet, bet, { kind: 'no-bet' }, { kind: 'stay-blind' }]
        let applied = false
        for (let i = 0; i < 6 && !applied; i++) applied = t.tryCommand(actor, { type: 'act', action: pick(actions) })?.status === 'applied'
        if (!applied) for (const action of [{ kind: 'call' }, { kind: 'all-in' }, { kind: 'fold' }]) if (t.tryCommand(actor, { type: 'act', action })?.status === 'applied') break
      } else if (round?.kind === 'svara-joining') {
        for (const id of present) if (rand() < 0.5) t.tryCommand(id, { type: rand() < 0.5 ? 'svara-join' : 'svara-decline' })
      } else if (round?.kind === 'reveal-choice' && rand() < 0.1) {
        t.tryCommand(round.winnerId, { type: rand() < 0.5 ? 'reveal-cards' : 'hide-cards' })
      }
      t.clock.advance(250)
      const now = t.state()
      if (t.errors.length) problem = `error ${t.errors[0]}`
      else if (t.row().revision !== checkedRevision && t.loadable() !== 'ok') problem = `snapshot ${t.loadable()}`
      else if (!chipsBalanced(now)) problem = 'chips'
      else if (Object.values(now.status).includes('absent')) problem = 'unexpected absence'
      checkedRevision = t.row().revision
    }
    const end = t.state(), finance = t.finance(), delta = t.coinDelta()
    if (!problem && end.phase !== 'finished') problem = `not finished: ${end.round?.kind ?? null}`
    if (!problem && (end.winnerId === null || finance.status !== 'paid')) problem = `winner=${end.winnerId} finance=${finance.status} ${finance.heldReason}`
    if (!problem && (t.payoutRows() !== 1 || !ids.every((id) => delta[id] === (id === end.winnerId ? PRIZE[players]! - FEE : -FEE)))) problem = `money ${JSON.stringify(delta)}`
    if (problem) failures.push({ seed, problem })
    coverage.svaraDeals += end.history.filter((r: any) => r.kind === 'svara').length
    coverage.allinSvaraDeals += end.history.filter((r: any) => r.kind === 'allin-svara').length
    coverage.matches++
    t.lobby.shutdown()
    db.close()
  }
  console.log(`  покритие: ${JSON.stringify(coverage)}`)
  check(`${FUZZ_MATCHES} случайни мача: всеки приключва с победител и едно изплащане, без грешки`, failures.length === 0, failures.slice(0, 5))
})

for (const close of closers) close()
for (const dir of tempDirs) {
  try { rmSync(dir, { recursive: true, force: true }) } catch { /* Windows: още заключен файл */ }
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)

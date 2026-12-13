/**
 * checkSvaraBotStorageStage3A.ts — Етап 3А на заместващия бот в „Свара“ (раздел 18 на
 * docs/svara-bot-takeover-architecture.md): запис, сериализация и валидация на състоянията по новите
 * правила (rulesVersion 2), детерминистично планиране на срок при повторен опит и гаранцията, че новите
 * правила остават изключени в production.
 *
 * Обхват (само 3А): валидаторът на записите познава новите полета, команди, срокове и дневник и отхвърля
 * (fail-closed) всичко друго; състоянията от Етап 1 и 2 минават през сериализация → валидация →
 * възстановяване без загуба; старите записи се четат без промяна; истинският SQLite запис; runtime-ът
 * (тестов флаг) пази и възстановява версията на правилата. Изпълнението на сроковете от lifecycle-а, ботовете
 * и рестартите на мачове с бот са Етапи 3Б–3Г.
 *
 * Пускане: npx tsx scripts/checkSvaraBotStorageStage3A.ts
 *   SVARA_STAGE3A_FUZZ=<брой случайни мача> (по подразбиране 150)
 */

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureServerDatabaseReady } from '../src/db/ensureServerDatabaseReady.js'
import { createSvaraMatchSnapshotStore, serializeSvaraStoredMatch } from '../src/db/svaraMatchSnapshotStore.js'
import * as engine from '../src/games/svara/engine/index.js'
import { planSvaraDeadlines } from '../src/games/svara/runtime/svaraDeadlines.js'
import { createSvaraMatchRuntime } from '../src/games/svara/runtime/svaraMatchRuntime.js'
import { SvaraPersistenceError, type SvaraMatchPersistence, type SvaraStoredMatch } from '../src/games/svara/runtime/svaraPersistence.js'
import { repairResolvedSvaraPotReferences, validateSvaraStoredMatch } from '../src/games/svara/runtime/svaraStoredMatchValidation.js'
import { SVARA_SNAPSHOT_FORBIDDEN_KEYS, createSvaraMatchSnapshotMessage, createSvaraPublicTable, createSvaraSpectatorSnapshotMessage, serializeSvaraSnapshotForClient } from '../src/games/svara/protocol/svaraSnapshotProtocol.js'
import { parseSvaraLobbyMessage } from '../src/games/svara/protocol/svaraLobbyProtocol.js'
import { chipTotal, mulberry32, Sim, type State } from './lib/svaraBotSimDriver.js'

// Тестовият режим на правилата е затворен по подразбиране; тази проверка го включва изрично (виж сценарий 9).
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
const invalid = (run: () => void): boolean => { try { run(); return false } catch (error) { return error instanceof SvaraPersistenceError && error.code === 'invalid-snapshot' } }
/** Windows държи файловете на отворена база: първо затваряме връзките, после трием (грешка при триенето не е провал на теста). */
function cleanup(directory: string, ...stores: Array<{ close(): void }>): void {
  for (const store of stores) { try { store.close() } catch { /* вече затворена */ } }
  try { rmSync(directory, { recursive: true, force: true }) } catch { /* временна папка; не е част от проверката */ }
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

// ── Случайни мачове: сериализация → валидация → възстановяване на всяко състояние ───────────────────

type Feature = 'bot-turn' | 'bot-join' | 'pause' | 'second-pause' | 'decided' | 'opponent-left' | 'departures-2' | 'rules1' | 'bot-act-command' | 'pause-command'
const samples = new Map<Feature, string>()
const featureCounts = new Map<Feature, number>()
const note = (feature: Feature, json: string) => { featureCounts.set(feature, (featureCounts.get(feature) ?? 0) + 1); if (!samples.has(feature)) samples.set(feature, json) }

/** Едно пълно преминаване на състоянието: същото, което runtime-ът и store-ът правят със записа. */
function roundTrip(stored: SvaraStoredMatch): { ok: boolean; problem?: string } {
  try {
    const json = serializeSvaraStoredMatch(stored) // строга сериализация + лека проверка (както при всеки запис)
    const parsed = JSON.parse(json) as SvaraStoredMatch
    validateSvaraStoredMatch(parsed) // пълна проверка (както при зареждане)
    const restored = engine.copyRestoredSvaraMatchForServer(parsed.state)
    if (JSON.stringify(restored) !== JSON.stringify(stored.state)) return { ok: false, problem: 'restored state differs' }
    const replanned = planSvaraDeadlines(restored, parsed.revision, parsed.deadlines, parsed.deadlineSequence, 0)
    if (JSON.stringify(replanned.deadlines) !== JSON.stringify(stored.deadlines) || replanned.deadlineSequence !== stored.deadlineSequence) return { ok: false, problem: 'plan differs after restore' }
    const s = stored.state
    const view = engine.describeSvaraLifecycle(s)
    if (s.rulesVersion === undefined) note('rules1', json)
    if (s.botTurn) note('bot-turn', json)
    if (view.joining && stored.deadlines.some((d) => d.kind === 'bot-action' && d.key.includes('bot-join'))) note('bot-join', json)
    if (s.pause) { note('pause', json); if (s.pause.departureIndexes.length > 1) note('second-pause', json) }
    if (s.decidedWinner) note('decided', json)
    if (s.finishReason === 'opponent-left') note('opponent-left', json)
    if ((s.departures?.length ?? 0) >= 2) note('departures-2', json)
    if (Object.values(s.processedCommands).some((c) => JSON.parse(c.fingerprint).type === 'bot-act')) note('bot-act-command', json)
    if (Object.values(s.processedCommands).some((c) => JSON.parse(c.fingerprint).type === 'finish-exit-pause')) note('pause-command', json)
    return { ok: true }
  } catch (error) {
    return { ok: false, problem: String((error as Error)?.message ?? error) }
  }
}

function playRandomMatch(seed: number, rules: 2 | null, onState: (sim: Sim, prev: State) => void): Sim {
  // onApply се задава в конструктора: състоянията на лобито и старта също се проверяват и записват.
  const random = mulberry32(seed * 7717)
  const players = 2 + (seed % 3)
  const sim = new Sim({ players, seed, ties: 0.3, turnSeconds: ([15, 20, 30] as const)[seed % 3], keyed: true, rules, botStrategy: (['cautious', 'normal', 'aggressive'] as const)[seed % 3],
    onApply: (prev, _next, _command, driver) => onState(driver, prev) })
  for (let steps = 0; steps < 20_000 && sim.state.phase === 'in-progress'; steps++) {
    const next = sim.nextAt()
    if (next === null) throw new Error(`stall at seed ${seed}`)
    const roll = random()
    const seated = sim.state.seats.filter((id) => sim.state.status[id] === 'active')
    const pick = seated[Math.floor(random() * seated.length)]!
    const at = sim.now + Math.floor(random() * Math.max(1, next - sim.now))
    if (roll < 0.05) { sim.now = at; sim.request({ type: 'request-return', playerId: pick }) }
    else if (roll < 0.05 + 0.04 * ([0.15, 0.5, 1] as const)[Math.floor(seed / 3) % 3]! && steps > 6) {
      sim.now = at
      sim.request({ type: 'exit', playerId: pick })
      // Второ напускане по време на паузата (само по новите правила).
      const end = sim.deadline('exit-pause')?.deadlineAt
      if (rules === 2 && end !== undefined && sim.state.phase === 'in-progress' && random() < 0.5) {
        const alive = sim.state.seats.filter((id) => sim.state.status[id] === 'active')
        sim.now += Math.floor(random() * Math.min(1500, Math.max(1, end - 1 - sim.now)))
        if (sim.now < end) sim.request({ type: 'exit', playerId: alive[Math.floor(random() * alive.length)]! })
      }
    }
    else if (roll < 0.40) {
      const actor = sim.turn()
      if (actor && !sim.controlled(actor)) {
        sim.now = at
        if (!sim.looked(actor) && random() < 0.5) sim.request({ type: 'look', playerId: actor })
        else sim.request({ type: 'act', playerId: actor, action: sim.legalActions(actor, random)[0]! })
      } else if (sim.state.round?.kind === 'svara-joining' && !sim.controlled(pick)) {
        sim.now = at
        sim.request({ type: random() < 0.6 ? 'svara-join' : 'svara-decline', playerId: pick })
      } else { sim.now = next; sim.settle() }
    } else { sim.now = next; sim.settle() }
  }
  return sim
}

const FUZZ = Number(process.env.SVARA_STAGE3A_FUZZ ?? 150)

await scenario('1. Всяко състояние на мач по новите правила минава сериализация → пълна валидация → възстановяване → същия план', () => {
  const problems: string[] = []
  let states = 0
  let finished = 0
  for (let seed = 1; seed <= FUZZ; seed++) {
    try {
      const sim = playRandomMatch(seed, 2, (driver) => {
        states++
        const result = roundTrip(driver.toStored())
        if (!result.ok) problems.push(`seed ${seed} rev ${driver.revision}: ${result.problem}`)
      })
      if (sim.state.phase === 'finished') finished++
    } catch (error) { problems.push(`seed ${seed}: ${String((error as Error)?.message ?? error)}`) }
  }
  console.log(`  проверени състояния: ${states}; завършили мачове: ${finished}; случаи: ${[...featureCounts].map(([k, v]) => `${k}=${v}`).join(' ')}`)
  check(`всичките ${states} състояния от ${FUZZ} мача са валидни и се възстановяват без разлика`, problems.length === 0 && finished === FUZZ, problems.slice(0, 5))
  for (const feature of ['bot-turn', 'bot-join', 'pause', 'second-pause', 'decided', 'opponent-left', 'departures-2', 'bot-act-command', 'pause-command'] as Feature[]) {
    check(`покрит вид състояние: ${feature}`, (featureCounts.get(feature) ?? 0) > 0)
  }
})

await scenario('2. Старите правила: записите са без нови полета и минават същата проверка; наследените записи се четат', () => {
  const problems: string[] = []
  let states = 0
  for (let seed = 1; seed <= Math.max(10, Math.floor(FUZZ / 5)); seed++) {
    playRandomMatch(seed * 3 + 1, null, (driver) => {
      states++
      const result = roundTrip(driver.toStored())
      if (!result.ok) problems.push(`seed ${seed} rev ${driver.revision}: ${result.problem}`)
      const s = driver.state
      if (['rulesVersion', 'botStrategy', 'botControlled', 'botTurn', 'departures', 'pause', 'decidedWinner'].some((key) => key in s)) problems.push(`seed ${seed}: new field in an old-rules state`)
    })
  }
  check(`${states} състояния по старите правила са валидни и без нови полета`, problems.length === 0 && (featureCounts.get('rules1') ?? 0) > 0, problems.slice(0, 5))
  const legacy = JSON.parse(readFileSync(new URL('./fixtures/svaraStage0LegacySnapshots.json', import.meta.url), 'utf8')).fixtures as Record<string, { snapshot: any }>
  const names = Object.keys(legacy)
  let readable = 0
  for (const name of names) {
    const snapshot = structuredClone(legacy[name]!.snapshot)
    repairResolvedSvaraPotReferences(snapshot)
    try { validateSvaraStoredMatch(snapshot); readable++ } catch { /* записите без следа остават отхвърлени */ }
  }
  check(`наследените записи от a61fc03d (${names.length}) се четат като преди`, readable === names.length, { readable, total: names.length })
})

await scenario('3. Fail-closed: всяко повредено или непознато поле, срок, команда и дневник се отхвърля', () => {
  const need = (feature: Feature) => { const json = samples.get(feature); if (!json) throw new Error(`няма образец за ${feature}`); return JSON.parse(json) as any }
  const mutations: Array<[string, Feature, (value: any) => void]> = [
    ['непознат вид срок', 'bot-turn', (v) => { v.deadlines[0].kind = 'mystery' }],
    ['двоен срок bot-action', 'bot-turn', (v) => { const d = v.deadlines.find((x: any) => x.kind === 'bot-action'); v.deadlines.push({ ...d, generation: v.deadlineSequence + 1, key: '[]' }); v.deadlineSequence += 1 }],
    ['bot-action за друг играч', 'bot-turn', (v) => { const d = v.deadlines.find((x: any) => x.kind === 'bot-action'); d.playerId = v.state.seats.find((id: string) => id !== d.playerId) }],
    ['bot-action без играч', 'bot-turn', (v) => { v.deadlines.find((x: any) => x.kind === 'bot-action').playerId = null }],
    ['bot-action с друг рунд', 'bot-turn', (v) => { v.deadlines.find((x: any) => x.kind === 'bot-action').roundId = 'deal-999' }],
    ['bot-action с променен ключ', 'bot-turn', (v) => { v.deadlines.find((x: any) => x.kind === 'bot-action').key += ' ' }],
    ['липсващ срок bot-action при отворен ход на бота', 'bot-turn', (v) => { v.deadlines = v.deadlines.filter((x: any) => x.kind !== 'bot-action') }],
    // Записът е НАПЪЛНО валиден по формата на старите правила (ключ и играч както ги планира старият планировчик),
    // така че го отхвърлят само правилата за новите: списъкът на срока (по вид) и сверката с плана.
    ['presence-wait при новите правила (иначе формално коректен)', 'bot-turn', (v) => { const view = engine.describeSvaraLifecycle(v.state); v.deadlines.push({ kind: 'presence-wait', key: JSON.stringify(['wait', view.readyPlayerIds]), generation: v.deadlineSequence + 1, phase: 'in-progress', baseRevision: 0, deadlineAt: 5, playerId: view.readyPlayerIds[0] ?? null, roundId: null, actionVersion: 0 }); v.deadlineSequence += 1 }],
    ['botTurn.botMoves < 0', 'bot-turn', (v) => { v.state.botTurn.botMoves = -1 }],
    ['botTurn.botMoves низ', 'bot-turn', (v) => { v.state.botTurn.botMoves = '0' }],
    ['botTurn с непознат играч', 'bot-turn', (v) => { v.state.botTurn.playerId = 'ghost' }],
    ['botTurn с излишно поле', 'bot-turn', (v) => { v.state.botTurn.extra = 1 }],
    ['botTurn липсва при отворен ход на заместен', 'bot-turn', (v) => { v.state.botTurn = null }],
    ['botControlled с непознат играч', 'bot-turn', (v) => { v.state.botControlled.push('ghost') }],
    ['botControlled с повторение', 'bot-turn', (v) => { v.state.botControlled.push(v.state.botControlled[0]) }],
    ['botControlled не е масив', 'bot-turn', (v) => { v.state.botControlled = 'p1' }],
    ['botControlled с излязъл играч', 'bot-turn', (v) => { v.state.status[v.state.botControlled[0]] = 'exited' }],
    ['статус „Липсва“ при новите правила', 'bot-turn', (v) => { v.state.status[v.state.seats.find((id: string) => !v.state.botControlled.includes(id))] = 'absent' }],
    ['непозната стратегия', 'bot-turn', (v) => { v.state.botStrategy = 'reckless' }],
    ['липсваща стратегия', 'bot-turn', (v) => { delete v.state.botStrategy }],
    ['липсващо семе на мача', 'bot-turn', (v) => { delete v.state.botSeed }],
    ['семе с неправилна форма', 'bot-turn', (v) => { v.state.botSeed = 'XYZ' }],
    ['семе с главни букви', 'bot-turn', (v) => { v.state.botSeed = v.state.botSeed.toUpperCase().replace(/[0-9]/g, 'A') }],
    ['семе не е низ', 'bot-turn', (v) => { v.state.botSeed = 12345678 }],
    ['семе при старите правила', 'rules1', (v) => { v.state.botSeed = '0123456789abcdef' }],
    ['absence-limit при новите правила (иначе формално коректен)', 'bot-turn', (v) => { v.deadlines.push({ kind: 'absence-limit', key: JSON.stringify(['absence-limit', v.state.seats[0], 1]), generation: v.deadlineSequence + 1, phase: 'in-progress', baseRevision: 0, deadlineAt: 5, playerId: null, roundId: null, actionVersion: 0 }); v.deadlineSequence += 1 }],
    ['rulesVersion 3', 'bot-turn', (v) => { v.state.rulesVersion = 3 }],
    ['rulesVersion без другите полета', 'bot-turn', (v) => { delete v.state.departures }],
    ['други полета без rulesVersion', 'bot-turn', (v) => { delete v.state.rulesVersion }],
    ['пауза с невалиден индекс', 'pause', (v) => { v.state.pause.departureIndexes = [9] }],
    ['пауза с празни индекси', 'pause', (v) => { v.state.pause.departureIndexes = [] }],
    ['пауза с друг идентификатор', 'pause', (v) => { v.state.pause.id = 'exit-pause-77' }],
    ['пауза с излишно поле', 'pause', (v) => { v.state.pause.note = true }],
    ['липсва срок exit-pause при пауза', 'pause', (v) => { v.deadlines = v.deadlines.filter((x: any) => x.kind !== 'exit-pause') }],
    ['срок exit-pause без пауза', 'pause', (v) => { v.state.pause = null }],
    ['exit-pause със сменен ключ', 'pause', (v) => { v.deadlines.find((x: any) => x.kind === 'exit-pause').key += ' ' }],
    ['exit-pause с играч', 'pause', (v) => { v.deadlines.find((x: any) => x.kind === 'exit-pause').playerId = v.state.seats[0] }],
    ['разпределяне: сумата не съвпада', 'pause', (v) => { v.state.departures[0].free += 1 }],
    ['разпределяне: трансфер 0', 'pause', (v) => { v.state.departures[0].transfers[0].amount = 0 }],
    ['разпределяне: получател е напусналият', 'pause', (v) => { v.state.departures[0].transfers[0].playerId = v.state.departures[0].playerId }],
    ['разпределяне: остатък без получател', 'pause', (v) => { v.state.departures[0].remainder = 1; v.state.departures[0].remainderTo = null }],
    ['разпределяне: напусналият не е „излязъл“', 'pause', (v) => { v.state.status[v.state.departures[0].playerId] = 'active' }],
    ['разпределяне: сума в дневника', 'pause', (v) => { const e = v.state.ledger.find((x: any) => x.type === 'exit-share'); if (e) e.amount += 1; else v.state.departures[0].free += 1 }],
    ['дневник exit-share, преименуван', 'pause', (v) => { const e = v.state.ledger.find((x: any) => x.type === 'exit-share'); if (e) e.type = 'mystery' }],
    ['запис за напускане, изтрит', 'pause', (v) => { v.state.departures = [] }],
    ['определен победител с непознат играч', 'decided', (v) => { v.state.decidedWinner.playerId = 'ghost' }],
    ['определен победител без byBot', 'decided', (v) => { v.state.decidedWinner = { playerId: v.state.decidedWinner.playerId } }],
    ['определен победител с byBot низ', 'decided', (v) => { v.state.decidedWinner.byBot = 'yes' }],
    ['край с друг победител от определения', 'opponent-left', (v) => { v.state.decidedWinner.playerId = v.state.seats.find((id: string) => id !== v.state.winnerId) }],
    ['край „противникът напусна“ при старите правила', 'rules1', (v) => { v.state.finishReason = 'opponent-left' }],
    ['ново поле при старите правила: botControlled', 'rules1', (v) => { v.state.botControlled = [] }],
    ['ново поле при старите правила: pause', 'rules1', (v) => { v.state.pause = null }],
    ['ново поле при старите правила: departures', 'rules1', (v) => { v.state.departures = [] }],
    ['срок bot-action при старите правила', 'rules1', (v) => { v.deadlines.push({ kind: 'bot-action', key: '[]', generation: v.deadlineSequence + 1, phase: 'in-progress', baseRevision: 0, deadlineAt: 5, playerId: null, roundId: null, actionVersion: 0 }); v.deadlineSequence += 1 }],
  ]
  for (const [name, feature, mutate] of mutations) {
    const value = need(feature)
    // Контрола: образецът е валиден; мутацията — не.
    let controlOk = true
    try { validateSvaraStoredMatch(clone(value)) } catch { controlOk = false }
    const mutated = clone(value)
    mutate(mutated)
    check(`${name}: ${controlOk ? 'отхвърлен' : 'КОНТРОЛАТА Е НЕВАЛИДНА'}`, controlOk && invalid(() => validateSvaraStoredMatch(mutated)))
  }
  // Команди в дневника.
  const withCommands = need('bot-act-command')
  const botKey = Object.keys(withCommands.state.processedCommands).find((key) => JSON.parse(withCommands.state.processedCommands[key].fingerprint).type === 'bot-act')!
  const retarget = (mutate: (command: any) => void) => (v: any) => { const entry = v.state.processedCommands[botKey]; const command = JSON.parse(entry.fingerprint); mutate(command); entry.fingerprint = JSON.stringify(command) }
  for (const [name, mutate] of [
    ['bot-act с непознато решение', (c: any) => { c.decision = { kind: 'dance' } }],
    ['bot-act без решение', (c: any) => { delete c.decision }],
    ['bot-act за непознат играч', (c: any) => { c.playerId = 'ghost' }],
    ['bot-act с отрицателен брой действия', (c: any) => { c.botMoves = -2 }],
  ] as Array<[string, (command: any) => void]>) {
    const mutated = clone(withCommands)
    retarget(mutate)(mutated)
    check(`${name}: отхвърлен`, invalid(() => validateSvaraStoredMatch(mutated)))
  }
  const asParticipant = clone(withCommands)
  const entry = asParticipant.state.processedCommands[botKey]
  const participantKey = JSON.stringify(['p', JSON.parse(entry.fingerprint).playerId, 'x'])
  delete asParticipant.state.processedCommands[botKey]
  const command = { ...JSON.parse(entry.fingerprint), commandId: participantKey }
  asParticipant.state.processedCommands[participantKey] = { fingerprint: JSON.stringify(command), outcome: { ...entry.outcome, commandId: participantKey } }
  check('bot-act като участническа команда: отхвърлен', invalid(() => validateSvaraStoredMatch(asParticipant)))
  const pauseCommands = need('pause-command')
  const pauseKey = Object.keys(pauseCommands.state.processedCommands).find((key) => JSON.parse(pauseCommands.state.processedCommands[key].fingerprint).type === 'finish-exit-pause')!
  const noPauseId = clone(pauseCommands)
  const pe = noPauseId.state.processedCommands[pauseKey]; const pc = JSON.parse(pe.fingerprint); delete pc.pauseId; pe.fingerprint = JSON.stringify(pc)
  check('finish-exit-pause без pauseId: отхвърлен', invalid(() => validateSvaraStoredMatch(noPauseId)))
  // Команди на новите правила в запис по старите.
  const old = need('rules1')
  const oldWithBotAct = clone(old)
  const oldKey = JSON.stringify(['s', 'zz'])
  const fake = { type: 'finish-exit-pause', commandId: oldKey, pauseId: 'exit-pause-1' }
  oldWithBotAct.state.processedCommands[oldKey] = { fingerprint: JSON.stringify(fake), outcome: { commandId: oldKey, type: 'finish-exit-pause', ledgerSeqFrom: null, ledgerSeqTo: null, completedRounds: [] } }
  check('finish-exit-pause в запис по старите правила: отхвърлен', invalid(() => validateSvaraStoredMatch(oldWithBotAct)))
})

await scenario('4. Строга сериализация: нищо не се записва със загуба на данни', () => {
  const sample = JSON.parse(samples.get('pause')!) as SvaraStoredMatch
  const ok = (mutate: (value: any) => void): boolean => { const value = clone(sample) as any; mutate(value); return invalid(() => serializeSvaraStoredMatch(value)) }
  check('образецът се сериализира', !invalid(() => serializeSvaraStoredMatch(sample)))
  check('undefined в ново поле → отказ', ok((v) => { v.state.decidedWinner = undefined }))
  check('undefined в botTurn → отказ', ok((v) => { v.state.botTurn = { playerId: 'p1', roundId: 'r', actionVersion: 1, botMoves: undefined } }))
  check('NaN → отказ', ok((v) => { v.state.departures[0].free = Number.NaN }))
  check('функция → отказ', ok((v) => { v.state.pause.id = () => 1 }))
  check('Date/клас → отказ', ok((v) => { v.state.pause = new Date() }))
  check('безкраен брой → отказ', ok((v) => { v.state.departures[0].free = Infinity }))
})

await scenario('5. Истински SQLite: запис, зареждане, активни мачове, приключили, проекция на ангажимента', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'svara-3a-'))
  const opened: Array<{ close(): void }> = []
  const databaseFilePath = join(directory, 'isolated.sqlite')
  process.env.SVARA_TEST_ENABLED = '1'
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: databaseFilePath })
    const store = await createSvaraMatchSnapshotStore(databaseFilePath)
    opened.push(store)
    const legacyScan = await createSvaraMatchSnapshotStore(databaseFilePath, { commitmentScan: 'legacy' })
    opened.push(legacyScan)
    let finishedMatches = 0
    const problems: string[] = []
    const total = Math.max(12, Math.floor(FUZZ / 10))
    for (let seed = 1; seed <= total; seed++) {
      const matchId = `t-${seed + 400}`
      let probed = false
      const sim = playRandomMatch(seed + 400, seed % 4 === 0 ? null : 2, (driver, prev) => {
        const stored = driver.toStored()
        try {
          // Ревизия 0 е регистрацията на масата (както registerMatch): вмъква се преди първата команда.
          if (driver.revision === 1) store.save({ formatVersion: 1, matchId, state: prev, revision: 0, deadlines: [], deadlineSequence: 0 }, null)
          store.save(stored, driver.revision === 0 ? null : driver.revision - 1)
          if (store.verifyWrite!(stored, driver.revision === 0 ? 0 : driver.revision - 1) !== 'written') problems.push(`${matchId} rev ${driver.revision}: verifyWrite`)
          if (!probed && driver.revision > 12 && driver.state.phase === 'in-progress') {
            probed = true
            const active = store.loadActiveMatches().filter((m) => m.matchId === matchId)
            if (active.length !== 1 || JSON.stringify(active[0]!.state) !== JSON.stringify(stored.state)) problems.push(`${matchId}: loadActiveMatches`)
            const a = [...(store.listActiveMatchCommitments?.() ?? new Map())].sort().join('|')
            const b = [...(legacyScan.listActiveMatchCommitments?.() ?? new Map())].sort().join('|')
            if (a !== b || !a.includes(matchId)) problems.push(`${matchId}: проекцията на ангажимента се различава от стария алгоритъм`)
          }
        } catch (error) { problems.push(`${matchId} rev ${driver.revision}: ${String((error as Error)?.message ?? error)}`) }
      })
      if (sim.state.phase === 'finished') {
        finishedMatches++
        const loaded = store.load(matchId)
        if (!loaded || loaded.state.phase !== 'finished' || loaded.state.winnerId !== sim.state.winnerId) problems.push(`${matchId}: зареждане на приключил мач`)
      }
    }
    check(`${total} мача записани стъпка по стъпка, заредени и сверени (приключили: ${finishedMatches})`, problems.length === 0 && finishedMatches === total, problems.slice(0, 5))
    const recent = store.listRecentFinished?.(24) ?? []
    const recentPublic = store.listRecentFinishedPublic?.(24) ?? []
    check('„Приключили“ показва мачовете и по новите правила; публичният и пълният списък съвпадат', recent.length === total && JSON.stringify(recent.map((m) => [m.matchId, m.winnerId])) === JSON.stringify(recentPublic.map((m) => [m.matchId, m.winnerId])))
    check('остарял запис (грешна ревизия) се отхвърля, както преди', (() => { try { store.save(JSON.parse(samples.get('pause')!), 3); return false } catch (error) { return error instanceof SvaraPersistenceError } })())
  } finally { cleanup(directory, ...opened) }
})

await scenario('6. Runtime: версията на правилата и стратегията се определят при старта и се пазят; production не ги получава', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'svara-3a-rt-'))
  const opened: Array<{ close(): void }> = []
  const databaseFilePath = join(directory, 'isolated.sqlite')
  process.env.SVARA_TEST_ENABLED = '1'
  const nowValue = 1_800_000_000_000
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: databaseFilePath })
    const store = await createSvaraMatchSnapshotStore(databaseFilePath)
    opened.push(store)
    const startMatch = (runtime: ReturnType<typeof createSvaraMatchRuntime>, matchId: string) => {
      runtime.registerMatch({ matchId, creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
      runtime.executeParticipantCommand(matchId, { playerId: 'p2' }, 'j2', { type: 'join-seat' })
      runtime.executeParticipantCommand(matchId, { playerId: 'p3' }, 'j3', { type: 'join-seat' })
      runtime.executeParticipantCommand(matchId, { playerId: 'p1' }, 'st', { type: 'start-match' })
      runtime.executeSystemCommand(matchId, 'sn', { type: 'start-next-round' })
    }
    // Без флага: стари правила.
    const plain = createSvaraMatchRuntime({ persistence: store, now: () => nowValue })
    startMatch(plain, 'rt-old')
    const oldState = plain.exportInternalStateForServer('rt-old')
    check('без флага мачът е по старите правила, без нови полета', oldState.phase === 'in-progress' && oldState.rulesVersion === undefined && !('botStrategy' in oldState) && !('pause' in oldState))
    // С флага: нови правила, стратегията по подразбиране е агресивна.
    const bots = createSvaraMatchRuntime({ persistence: store, now: () => nowValue, botRulesForTests: {} })
    startMatch(bots, 'rt-new')
    const newState = bots.exportInternalStateForServer('rt-new')
    check('с тестовия флаг мачът е по новите правила; стратегия по подразбиране „агресивна“', newState.rulesVersion === 2 && newState.botStrategy === 'aggressive' && newState.botControlled!.length === 0 && newState.departures!.length === 0 && newState.pause === null && newState.decidedWinner === null)
    const cautious = createSvaraMatchRuntime({ persistence: store, now: () => nowValue, botRulesForTests: { strategy: 'cautious' } })
    startMatch(cautious, 'rt-cautious')
    check('избраната стратегия се фиксира при старта', cautious.exportInternalStateForServer('rt-cautious').botStrategy === 'cautious')
    // Мачът е регистриран с флага, но стартира без него: версията се определя при РЕАЛНОТО стартиране.
    const lateOff = createSvaraMatchRuntime({ persistence: store, now: () => nowValue })
    lateOff.registerMatch({ matchId: 'rt-late', creator: { playerId: 'p1' }, capacity: 2, entryFee: 5000, startMode: 'manual' })
    check('мач, стартиран без флага, остава по старите правила', (() => {
      lateOff.executeParticipantCommand('rt-late', { playerId: 'p2' }, 'j', { type: 'join-seat' })
      lateOff.executeParticipantCommand('rt-late', { playerId: 'p1' }, 's', { type: 'start-match' })
      return lateOff.exportInternalStateForServer('rt-late').rulesVersion === undefined
    })())
    // Рестарт: ново runtime БЕЗ флага възстановява мача по новите правила (версията е в състоянието).
    const dealId = (bots.exportInternalStateForServer('rt-new').round as any).roundId as string
    bots.executeSystemCommand('rt-new', 'fd', { type: 'finish-dealing', roundId: dealId })
    const actor = (bots.exportInternalStateForServer('rt-new').round as any).betting.toAct as string
    const stateAtTimeout = bots.exportInternalStateForServer('rt-new')
    bots.executeSystemCommand('rt-new', 'to', { type: 'turn-timeout', playerId: actor, roundId: dealId, actionVersion: engine.describeSvaraLifecycle(stateAtTimeout).actionVersion })
    const taken = bots.exportInternalStateForServer('rt-new')
    check('поемане при изтекъл ход: заместен + планиран ход на бота, срок bot-action записан', taken.botControlled!.includes(actor) && taken.botTurn?.playerId === actor && bots.getDeadlinesForServer('rt-new').some((d) => d.kind === 'bot-action'))
    const before = bots.exportStoredMatchForServer('rt-new')
    const restarted = createSvaraMatchRuntime({ persistence: store, now: () => nowValue + 60_000 }) // без флага
    restarted.restoreMatchesForServer(store.loadActiveMatches().filter((m) => m.matchId === 'rt-new'))
    const after = restarted.exportStoredMatchForServer('rt-new')
    check('след рестарт без флага мачът е същият: състояние, ревизия, срокове, поредица', JSON.stringify(after) === JSON.stringify(before))
    restarted.executeParticipantCommand('rt-new', { playerId: actor }, 'ret', { type: 'request-return' })
    const returned = restarted.exportInternalStateForServer('rt-new')
    check('„Върни се“ действа по новите правила (без флага): махa заместването, ходът на бота остава', !returned.botControlled!.includes(actor) && returned.botTurn?.playerId === actor && returned.rulesVersion === 2)
    const other = returned.seats.find((id) => id !== actor)!
    restarted.executeParticipantCommand('rt-new', { playerId: other }, 'ex', { type: 'exit' })
    const exited = restarted.exportInternalStateForServer('rt-new')
    check('напускане по новите правила след рестарт: разпределяне и пауза, чиповете са запазени', exited.departures!.length === 1 && !!exited.pause && chipTotal(exited) === exited.totalChips)
    const paused = restarted.exportStoredMatchForServer('rt-new')
    const again = createSvaraMatchRuntime({ persistence: store, now: () => nowValue + 61_000 })
    again.restoreMatchesForServer(store.loadActiveMatches().filter((m) => m.matchId === 'rt-new'))
    check('рестарт по време на паузата: състоянието и сроковете са същите; нищо не е разпределено повторно', JSON.stringify(again.exportStoredMatchForServer('rt-new')) === JSON.stringify(paused) && again.exportInternalStateForServer('rt-new').departures!.length === 1)
    // Production никога не получава тестовия режим.
    const previous = process.env.NODE_ENV
    process.env.NODE_ENV = 'production'
    let refused = false
    try { createSvaraMatchRuntime({ botRulesForTests: {} }) } catch { refused = true }
    process.env.NODE_ENV = previous
    check('в production тестовият режим се отказва', refused)
    const sources = ['createSvaraLobby.ts', 'createPersistentSvaraLobby.ts'].map((name) => readFileSync(new URL(`../src/games/svara/${name}`, import.meta.url), 'utf8'))
      .concat(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'))
    check('production кодът (лоби, постоянно лоби, index) не споменава botRulesForTests', sources.every((text) => !text.includes('botRulesForTests')))
  } finally { cleanup(directory, ...opened) }
})

await scenario('7. Детерминистично планиране при повторен опит и неясен COMMIT (същата команда → същият срок)', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'svara-3a-det-'))
  const opened: Array<{ close(): void }> = []
  const databaseFilePath = join(directory, 'isolated.sqlite')
  process.env.SVARA_TEST_ENABLED = '1'
  const nowValue = 1_800_000_000_000
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: databaseFilePath })
    const store = await createSvaraMatchSnapshotStore(databaseFilePath)
    opened.push(store)
    const candidates: SvaraStoredMatch[] = []
    let mode: 'pass' | 'fail-not-written' | 'fail-unknown' = 'pass'
    const persistence: SvaraMatchPersistence = { ...store,
      save(candidate, expected, options) {
        if (candidate.deadlines.some((d) => d.kind === 'bot-action')) candidates.push(structuredClone(candidate))
        if (mode === 'fail-not-written') throw new SvaraPersistenceError('write-failed', 'not-written')
        store.save(candidate, expected, options)
        if (mode === 'fail-unknown') throw new SvaraPersistenceError('write-failed', 'unknown')
      } }
    const runtime = createSvaraMatchRuntime({ persistence, now: () => nowValue, botRulesForTests: {} })
    runtime.registerMatch({ matchId: 'det', creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
    runtime.executeParticipantCommand('det', { playerId: 'p2' }, 'j2', { type: 'join-seat' })
    runtime.executeParticipantCommand('det', { playerId: 'p3' }, 'j3', { type: 'join-seat' })
    runtime.executeParticipantCommand('det', { playerId: 'p1' }, 'st', { type: 'start-match' })
    runtime.executeSystemCommand('det', 'sn', { type: 'start-next-round' })
    const roundId = (runtime.exportInternalStateForServer('det').round as any).roundId as string
    runtime.executeSystemCommand('det', 'fd', { type: 'finish-dealing', roundId })
    const state = runtime.exportInternalStateForServer('det')
    const actor = (state.round as any).betting.toAct as string
    const timeout = { type: 'turn-timeout' as const, playerId: actor, roundId, actionVersion: engine.describeSvaraLifecycle(state).actionVersion }
    // 1) Неуспешен запис (сигурно не е записан) и повторен опит със същата команда.
    mode = 'fail-not-written'
    let failed1 = false
    try { runtime.executeSystemCommand('det', 'to', timeout, { nonBlocking: true }) } catch (error) { failed1 = error instanceof SvaraPersistenceError }
    mode = 'pass'
    runtime.executeSystemCommand('det', 'to', timeout, { nonBlocking: true })
    const delays = candidates.map((c) => c.deadlines.find((d) => d.kind === 'bot-action')!.deadlineAt - nowValue)
    check('неуспешният запис не променя нищо; повторният опит е успешен', failed1 && runtime.exportInternalStateForServer('det').botTurn?.playerId === actor && candidates.length === 2)
    check('повторният опит планира СЪЩОТО закъснение на бота (1000–2000 ms)', delays.length === 2 && delays[0] === delays[1] && delays[0]! >= 1000 && delays[0]! <= 2000, delays)
    check('закъснението не е константа за различните мачове (семето на мача се ползва)', (() => {
      const seen = new Set<number>()
      const probe = createSvaraMatchRuntime({ now: () => nowValue, botRulesForTests: {} })
      for (let i = 0; i < 12; i++) {
        const id = `probe-${i}`
        probe.registerMatch({ matchId: id, creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
        probe.executeParticipantCommand(id, { playerId: 'p2' }, 'j2', { type: 'join-seat' })
        probe.executeParticipantCommand(id, { playerId: 'p3' }, 'j3', { type: 'join-seat' })
        probe.executeParticipantCommand(id, { playerId: 'p1' }, 'st', { type: 'start-match' })
        probe.executeSystemCommand(id, 'sn', { type: 'start-next-round' })
        const rid = (probe.exportInternalStateForServer(id).round as any).roundId as string
        probe.executeSystemCommand(id, 'fd', { type: 'finish-dealing', roundId: rid })
        const s = probe.exportInternalStateForServer(id)
        probe.executeSystemCommand(id, 'to', { type: 'turn-timeout', playerId: (s.round as any).betting.toAct, roundId: rid, actionVersion: engine.describeSvaraLifecycle(s).actionVersion })
        seen.add(probe.getDeadlinesForServer(id).find((d) => d.kind === 'bot-action')!.deadlineAt - nowValue)
      }
      return seen.size > 1
    })())
    // 2) Неясен COMMIT: редът е записан, но резултатът е неизвестен — следващата команда приема кандидата.
    const second = createSvaraMatchRuntime({ persistence, now: () => nowValue, botRulesForTests: {} })
    second.registerMatch({ matchId: 'det2', creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
    second.executeParticipantCommand('det2', { playerId: 'p2' }, 'j2', { type: 'join-seat' })
    second.executeParticipantCommand('det2', { playerId: 'p3' }, 'j3', { type: 'join-seat' })
    second.executeParticipantCommand('det2', { playerId: 'p1' }, 'st', { type: 'start-match' })
    second.executeSystemCommand('det2', 'sn', { type: 'start-next-round' })
    const rid2 = (second.exportInternalStateForServer('det2').round as any).roundId as string
    second.executeSystemCommand('det2', 'fd', { type: 'finish-dealing', roundId: rid2 })
    const s2 = second.exportInternalStateForServer('det2')
    const timeout2 = { type: 'turn-timeout' as const, playerId: (s2.round as any).betting.toAct as string, roundId: rid2, actionVersion: engine.describeSvaraLifecycle(s2).actionVersion }
    candidates.length = 0
    mode = 'fail-unknown'
    let unknown = false
    try { second.executeSystemCommand('det2', 'to', timeout2, { nonBlocking: true }) } catch (error) { unknown = error instanceof SvaraPersistenceError && error.outcome === 'unknown' }
    mode = 'pass'
    // Повторният опит със СЪЩОТО id: потвърждава се записът и командата е „дубликат“ — нищо не се прави втори път.
    const retry = second.executeSystemCommand('det2', 'to', timeout2, { nonBlocking: true })
    const stored = store.load('det2')!
    check('неясен COMMIT: повторният опит е дубликат, без второ действие', unknown && retry.status === 'duplicate')
    check('приетият кандидат е точно записаният: състояние, срокове, поредица', JSON.stringify(second.exportStoredMatchForServer('det2')) === JSON.stringify(stored) && candidates.length === 1)
    check('поемането е изпълнено точно веднъж (един запис botTurn, една команда в дневника)', stored.state.botControlled!.length === 1 && Object.values(stored.state.processedCommands).filter((c) => JSON.parse(c.fingerprint).type === 'turn-timeout').length === 1)
  } finally { cleanup(directory, ...opened) }
})

await scenario('8. Публичните построители не се чупят от новите състояния и не изтичат новите вътрешни полета', () => {
  const problems: string[] = []
  // Етап 4: `botControlled` (само булево) и `pause` (само null или {id, distributions}) са НАРОЧНО публични; останалото остава вътрешно.
  const privateKeys = ['botTurn', 'botStrategy', 'botSeed', 'departures', 'decidedWinner', 'rulesVersion']
  const shapeProblems = (value: unknown, path: string): string[] => {
    if (!value || typeof value !== 'object') return []
    const out: string[] = []
    for (const [key, child] of Object.entries(value)) {
      if (key === 'botControlled' && typeof child !== 'boolean') out.push(`${path}.botControlled не е булево`)
      if (key === 'pause' && child !== null && (typeof child !== 'object' || Object.keys(child).sort().join() !== 'distributions,id')) out.push(`${path}.pause с непозволена форма`)
      out.push(...shapeProblems(child, `${path}.${key}`))
    }
    return out
  }
  let checked = 0
  for (const seed of [3, 7, 11, 14, 20, 26, 31, 40]) {
    playRandomMatch(seed, 2, (driver) => {
      if (driver.revision % 5 !== 0 && driver.state.phase !== 'finished') return
      checked++
      try {
        const matchId = driver.state.config.tableId
        const table = createSvaraPublicTable(matchId, driver.state)
        const messages: unknown[] = [table, createSvaraSpectatorSnapshotMessage(matchId, driver.state)]
        for (const id of driver.state.seats) messages.push(createSvaraMatchSnapshotMessage(matchId, driver.state, id))
        const json = JSON.stringify(messages)
        // Забранените ключове са и работна защита на излизането към клиента: истинските съобщения я минават без отказ.
        for (const message of messages.slice(2)) serializeSvaraSnapshotForClient(message)
        for (const key of privateKeys) if (json.includes(`"${key}"`)) problems.push(`seed ${seed} rev ${driver.revision}: изтича ${key}`)
        for (const problem of shapeProblems(messages, 'm')) problems.push(`seed ${seed} rev ${driver.revision}: ${problem}`)
        if (JSON.stringify(messages[0]).includes('botControlled') || JSON.stringify(messages[0]).includes('"pause"')) problems.push(`seed ${seed} rev ${driver.revision}: публичната маса носи ново име`)
        if (driver.state.phase === 'finished' && driver.state.finishReason === 'opponent-left') {
          const result = (createSvaraMatchSnapshotMessage(matchId, driver.state, driver.state.seats[0]!) as any).result
          if (!result || result.finished !== true || result.aborted !== false) problems.push(`seed ${seed}: резултат при „противникът напусна“`)
        }
      } catch (error) { problems.push(`seed ${seed} rev ${driver.revision}: ${String((error as Error)?.message ?? error)}`) }
    })
  }
  check(`публична маса, snapshot-и и наблюдение за ${checked} състояния: без изключения и без нови вътрешни полета`, problems.length === 0 && checked > 50, problems.slice(0, 5))
})

// ── Етап 3А, преглед: семе на мача, рестарти, затворен тестов режим, забранени ключове ─────────────────

/** Мач с трима играчи по новите правила до първия изтекъл ход; връща готовата команда за изтекло време. */
function prepareTimedOutTurn(runtime: ReturnType<typeof createSvaraMatchRuntime>, matchId: string) {
  runtime.registerMatch({ matchId, creator: { playerId: 'p1' }, capacity: 3, entryFee: 5000, startMode: 'manual' })
  runtime.executeParticipantCommand(matchId, { playerId: 'p2' }, 'j2', { type: 'join-seat' })
  runtime.executeParticipantCommand(matchId, { playerId: 'p3' }, 'j3', { type: 'join-seat' })
  runtime.executeParticipantCommand(matchId, { playerId: 'p1' }, 'st', { type: 'start-match' })
  runtime.executeSystemCommand(matchId, 'sn', { type: 'start-next-round' })
  const roundId = (runtime.exportInternalStateForServer(matchId).round as any).roundId as string
  runtime.executeSystemCommand(matchId, 'fd', { type: 'finish-dealing', roundId })
  const state = runtime.exportInternalStateForServer(matchId)
  const actor = (state.round as any).betting.toAct as string
  return { actor, roundId, timeout: { type: 'turn-timeout' as const, playerId: actor, roundId, actionVersion: engine.describeSvaraLifecycle(state).actionVersion } }
}

await scenario('9. Семе на мача: повторен опит, рестарт преди COMMIT, рестарт след COMMIT, възстановяване на записан bot-action', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'svara-3a-seed-'))
  const opened: Array<{ close(): void }> = []
  const databaseFilePath = join(directory, 'isolated.sqlite')
  process.env.SVARA_TEST_ENABLED = '1'
  let clock = 1_800_000_000_000
  try {
    await ensureServerDatabaseReady({ databaseFilePathOverride: databaseFilePath })
    const store = await createSvaraMatchSnapshotStore(databaseFilePath)
    opened.push(store)
    type Mode = 'pass' | 'fail-not-written' | 'fail-unknown'
    let mode: Mode = 'pass'
    const attempts: SvaraStoredMatch[] = []
    const persistence: SvaraMatchPersistence = { ...store,
      save(candidate, expected, options) {
        if (candidate.deadlines.some((d) => d.kind === 'bot-action')) attempts.push(structuredClone(candidate))
        if (mode === 'fail-not-written') throw new SvaraPersistenceError('write-failed', 'not-written')
        store.save(candidate, expected, options)
        if (mode === 'fail-unknown') throw new SvaraPersistenceError('write-failed', 'unknown')
      } }
    const instance = () => createSvaraMatchRuntime({ persistence, now: () => clock, botRulesForTests: {} })
    const restore = (matchId: string) => { const next = instance(); next.restoreMatchesForServer(store.loadActiveMatches().filter((m) => m.matchId === matchId)); return next }
    const botDeadline = (snapshot: SvaraStoredMatch) => snapshot.deadlines.find((d) => d.kind === 'bot-action')!

    const first = instance()
    const { actor, timeout } = prepareTimedOutTurn(first, 'seed')
    const seed = first.exportInternalStateForServer('seed').botSeed
    check('семето се тегли при реалния старт: 16 hex, записано в състоянието и в SQLite', /^[0-9a-f]{16}$/.test(seed ?? '') && store.load('seed')!.state.botSeed === seed)
    const second = instance()
    prepareTimedOutTurn(second, 'seed-other')
    check('друг мач получава друго семе', second.exportInternalStateForServer('seed-other').botSeed !== seed)

    // 1) Повторен опит в същия процес: сигурно непрочетен запис, времето тече между опитите.
    mode = 'fail-not-written'
    clock += 100
    let failedOnce = false
    try { first.executeSystemCommand('seed', 'to-1', timeout, { nonBlocking: true }) } catch (error) { failedOnce = error instanceof SvaraPersistenceError }
    mode = 'pass'
    clock += 700
    first.executeSystemCommand('seed', 'to-1', timeout, { nonBlocking: true })
    const [attemptA, attemptB] = attempts
    const delayA = botDeadline(attemptA!).deadlineAt - (clock - 700), delayB = botDeadline(attemptB!).deadlineAt - clock
    check('повторен опит в същия процес: същото закъснение (интервалът е равен; абсолютният момент следва часовника)', failedOnce && attempts.length === 2 && delayA === delayB && delayA >= 1000 && delayA <= 2000, { delayA, delayB })
    check('записаният срок е на успешния опит и е планиран веднъж', store.load('seed')!.deadlines.filter((d) => d.kind === 'bot-action').length === 1 && botDeadline(store.load('seed')!).deadlineAt === botDeadline(attemptB!).deadlineAt)

    // 2) Рестарт ПРЕДИ успешен COMMIT: нов процес, нищо не е записано; кандидатът е байт по байт същият.
    attempts.length = 0
    const alt = instance()
    const altSeed = prepareTimedOutTurn(alt, 'restart-before')
    mode = 'fail-not-written'
    const storedBeforeFailure = JSON.stringify(alt.exportStoredMatchForServer('restart-before'))
    try { alt.executeSystemCommand('restart-before', 'to-a', altSeed.timeout, { nonBlocking: true }) } catch { /* очаквано */ }
    check('неуспешен запис: мачът, сроковете (вкл. изтеклият ход) и поредицата са непроменени — нищо не се удължава', JSON.stringify(alt.exportStoredMatchForServer('restart-before')) === storedBeforeFailure)
    const candidateBefore = attempts[0]!
    const dbBefore = store.load('restart-before')!
    const revived = restore('restart-before') // „новият процес“: нова инстанция на runtime-а (и lifecycle-а), същата база
    attempts.length = 0
    try { revived.executeSystemCommand('restart-before', 'other-namespace:to-b', altSeed.timeout, { nonBlocking: true }) } catch { /* очаквано */ }
    const candidateAfter = attempts[0]!
    // Единствената разлика е идентификаторът на системната команда (ново пространство след рестарта) — той е в processedCommands.
    const withoutIds = (snapshot: SvaraStoredMatch) => { const copy = structuredClone(snapshot) as any; copy.state.processedCommands = Object.values(copy.state.processedCommands).map((c: any) => { const body = JSON.parse(c.fingerprint); delete body.commandId; return body }); return JSON.stringify(copy) }
    check('рестарт преди COMMIT: базата е непроменена (ревизия N), а кандидатът след рестарта е идентичен със загубения — състояние, срокове, поредица, ревизия (различава се само id на командата)', dbBefore.revision === candidateBefore.revision - 1 && store.load('restart-before')!.revision === dbBefore.revision && withoutIds(candidateBefore) === withoutIds(candidateAfter) && JSON.stringify(botDeadline(candidateBefore)) === JSON.stringify(botDeadline(candidateAfter)), { before: botDeadline(candidateBefore), after: botDeadline(candidateAfter) })
    mode = 'pass'
    revived.executeSystemCommand('restart-before', 'other-namespace:to-c', altSeed.timeout, { nonBlocking: true })
    check('след успешния запис поемането е точно едно', store.load('restart-before')!.state.botControlled!.length === 1 && store.load('restart-before')!.revision === candidateBefore.revision)

    // 3) Рестарт СЛЕД успешен COMMIT, но преди потвърждението (неясен резултат): записът е в базата.
    attempts.length = 0
    const unknownRun = instance()
    const u = prepareTimedOutTurn(unknownRun, 'restart-after')
    mode = 'fail-unknown'
    let unknown = false
    try { unknownRun.executeSystemCommand('restart-after', 'to-u', u.timeout, { nonBlocking: true }) } catch (error) { unknown = error instanceof SvaraPersistenceError && error.outcome === 'unknown' }
    mode = 'pass'
    const recorded = store.load('restart-after')!
    const recordedBot = botDeadline(recorded)
    clock += 60_000 // процесът умира и се връща след минута
    const afterRestart = restore('restart-after')
    const exported = afterRestart.exportStoredMatchForServer('restart-after')
    check('рестарт след COMMIT (неясен резултат): възстановеният мач е точно записаният, срокът bot-action — непроменен', unknown && JSON.stringify(exported) === JSON.stringify(recorded) && JSON.stringify(botDeadline(exported)) === JSON.stringify(recordedBot))
    // Друг, различен от записания, процес повтаря системната команда с ново id (пространството е ново): нищо не се записва втори път.
    const revisionBefore = afterRestart.getMatchRevision('restart-after')
    let repeated: string | null = 'приета'
    try { afterRestart.executeSystemCommand('restart-after', 'new-namespace:to-u', u.timeout, { nonBlocking: true }) } catch (error) { repeated = String((error as { code?: string }).code ?? error) }
    check('същата системна команда с ново id след рестарта е отхвърлена от състоянието; ревизията и записът не се променят', repeated !== 'приета' && afterRestart.getMatchRevision('restart-after') === revisionBefore && store.load('restart-after')!.revision === recorded.revision, repeated)
    // Записаната идентичност на системна команда е трайна: същото id и същото съдържание след рестарта е „дубликат“,
    // същото id с друго съдържание е конфликт. (Стабилното формиране на id от lifecycle-а е условие за приемане на 3Б.)
    const sameId = afterRestart.executeSystemCommand('restart-after', 'to-u', u.timeout, { nonBlocking: true })
    let conflictCode = ''
    try { afterRestart.executeSystemCommand('restart-after', 'to-u', { ...u.timeout, actionVersion: u.timeout.actionVersion + 1 }, { nonBlocking: true }) } catch (error) { conflictCode = String((error as { code?: string }).code ?? error) }
    check('записаното id на системна команда е трайно: същото id и съдържание след рестарт е „дубликат“; същото id с друго съдържание — command-id-conflict; ревизията не се мести', sameId.status === 'duplicate' && conflictCode === 'command-id-conflict' && afterRestart.getMatchRevision('restart-after') === revisionBefore, { status: sameId.status, conflictCode })
    // Участник: повторение на същата команда със същото id след рестарт е дубликат.
    const rClient = instance()
    prepareTimedOutTurn(rClient, 'client-retry')
    const t2 = rClient.exportInternalStateForServer('client-retry')
    rClient.executeSystemCommand('client-retry', 'to-r', { type: 'turn-timeout', playerId: (t2.round as any).betting.toAct, roundId: (t2.round as any).roundId, actionVersion: engine.describeSvaraLifecycle(t2).actionVersion })
    const taker = (rClient.exportInternalStateForServer('client-retry').botControlled as string[])[0]!
    mode = 'fail-unknown'
    try { rClient.executeParticipantCommand('client-retry', { playerId: taker }, 'ret-1', { type: 'request-return' }) } catch { /* очаквано */ }
    mode = 'pass'
    const clientAfter = restore('client-retry')
    const stored = store.load('client-retry')!
    const dup = clientAfter.executeParticipantCommand('client-retry', { playerId: taker }, 'ret-1', { type: 'request-return' })
    check('участник: същата команда със същото id след рестарта е „дубликат“, без второ действие', dup.status === 'duplicate' && clientAfter.getMatchRevision('client-retry') === stored.revision && store.load('client-retry')!.revision === stored.revision)

    // 4) Възстановяване на вече записан bot-action: по-късен процес и друг ход на часовника не го преплануват.
    const planA = botDeadline(afterRestart.exportStoredMatchForServer('restart-after'))
    clock += 10 * 60_000
    const later = restore('restart-after')
    const planB = botDeadline(later.exportStoredMatchForServer('restart-after'))
    later.executeParticipantCommand('restart-after', { playerId: u.actor }, 'return-after', { type: 'request-return' }) // нов запис → ново планиране
    const afterOtherCommand = store.load('restart-after')!.deadlines.find((d) => d.kind === 'bot-action')
    check('записаният bot-action остава същият (момент, пореден номер) след по-късен рестарт', JSON.stringify(planA) === JSON.stringify(planB) && JSON.stringify(planA) === JSON.stringify(recordedBot))
    check('и след нова команда на мача (ново планиране) записаният срок е същият — не се създава наново (ревизията е по-висока)', store.load('restart-after')!.revision > recorded.revision && !!afterOtherCommand && JSON.stringify(afterOtherCommand) === JSON.stringify(recordedBot), afterOtherCommand)
  } finally { cleanup(directory, ...opened) }
})

await scenario('10. Тестовият режим е затворен по подразбиране и недостъпен отвън', () => {
  const saved = { env: process.env.NODE_ENV, flag: process.env.SVARA_BOT_RULES_TEST }
  const attempt = (nodeEnv: string | undefined, flag: string | undefined): 'допуснат' | 'отказан' => {
    if (nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = nodeEnv
    if (flag === undefined) delete process.env.SVARA_BOT_RULES_TEST; else process.env.SVARA_BOT_RULES_TEST = flag
    try { createSvaraMatchRuntime({ botRulesForTests: {} }); return 'допуснат' } catch { return 'отказан' }
  }
  try {
    check('липсващ NODE_ENV и липсващ изричен флаг → отказан (затворено по подразбиране)', attempt(undefined, undefined) === 'отказан')
    check('NODE_ENV=production и без флаг → отказан', attempt('production', undefined) === 'отказан')
    check('NODE_ENV=production дори с изричния флаг → отказан', attempt('production', '1') === 'отказан')
    check('NODE_ENV=development без флаг → отказан', attempt('development', undefined) === 'отказан')
    check('празен или различен от „1“ флаг → отказан', attempt(undefined, '') === 'отказан' && attempt(undefined, 'true') === 'отказан' && attempt('test', '0') === 'отказан')
    check('само при изричен флаг „1“ и NODE_ENV≠production → допуснат (тестови скриптове)', attempt(undefined, '1') === 'допуснат' && attempt('test', '1') === 'допуснат')
    check('обикновеният runtime (без опцията) не се влияе от флага или средата', (() => { process.env.NODE_ENV = 'production'; delete process.env.SVARA_BOT_RULES_TEST; try { createSvaraMatchRuntime({}); return true } catch { return false } })())
  } finally {
    if (saved.env === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved.env
    if (saved.flag === undefined) delete process.env.SVARA_BOT_RULES_TEST; else process.env.SVARA_BOT_RULES_TEST = saved.flag
  }
  // Клиентски команди: нито един път не носи опциите на runtime-а.
  const injected = { rulesVersion: 2, botStrategy: 'cautious', botSeed: '0123456789abcdef', botRulesForTests: {}, env: { rulesVersion: 2 } }
  const runtime = createSvaraMatchRuntime({})
  runtime.registerMatch({ matchId: 'inj', creator: { playerId: 'p1' }, capacity: 2, entryFee: 5000, startMode: 'manual', ...injected } as never)
  runtime.executeParticipantCommand('inj', { playerId: 'p2' }, 'j', { type: 'join-seat', ...injected } as never)
  runtime.executeParticipantCommand('inj', { playerId: 'p1' }, 's', { type: 'start-match', ...injected } as never)
  const plain = runtime.exportInternalStateForServer('inj')
  check('команди с вмъкнати rulesVersion/botStrategy/botSeed/botRulesForTests/env не включват новите правила', plain.phase === 'in-progress' && plain.rulesVersion === undefined && plain.botStrategy === undefined && plain.botSeed === undefined)
  let refused = 0
  for (const type of ['bot-act', 'finish-exit-pause', 'turn-timeout', 'start-next-round', 'set-absent', 'activate-returns']) {
    try { runtime.executeParticipantCommand('inj', { playerId: 'p1' }, `sys-${type}`, { type } as never) } catch (error) { if ((error as { code?: string }).code === 'command-not-allowed') refused++ }
  }
  check('участник не може да подаде системните команди (вкл. bot-act и finish-exit-pause)', refused === 6, refused)
  // WebSocket/протокол: парсерът връща само изброени полета.
  const parsed = parseSvaraLobbyMessage({ type: 'submit_svara_command', matchId: 'm', commandId: 'c', expectedRevision: 1, command: { type: 'look', ...injected }, ...injected }) as any
  check('WS съобщение submit_svara_command: вмъкнатите полета се изхвърлят от парсера', !!parsed && JSON.stringify(parsed.command) === '{"type":"look"}' && !('rulesVersion' in parsed) && !('botRulesForTests' in parsed))
  check('WS съобщение с команда bot-act, start-match или finish-exit-pause се отхвърля от парсера', ['bot-act', 'finish-exit-pause', 'start-match', 'turn-timeout'].every((type) => parseSvaraLobbyMessage({ type: 'submit_svara_command', matchId: 'm', commandId: 'c', expectedRevision: 1, command: { type } }) === null))
  const create = parseSvaraLobbyMessage({ type: 'create_svara_table', requestId: 'r', capacity: 3, entryFee: 5000, startMode: 'manual', ...injected }) as any
  check('WS съобщение create_svara_table: парсерът не предава rulesVersion/botStrategy/botSeed/botRulesForTests', !!create && !('rulesVersion' in create) && !('botStrategy' in create) && !('botSeed' in create) && !('botRulesForTests' in create), create)
  // Изходният код: опцията и средата се споменават само в runtime-а; единственият production runtime е без опции.
  const walk = (directory: URL, out: string[] = []): string[] => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = new URL(entry.name + (entry.isDirectory() ? '/' : ''), directory)
      if (entry.isDirectory()) walk(child, out); else if (entry.name.endsWith('.ts')) out.push(fileURLToPath(child))
    }
    return out
  }
  const sources = walk(new URL('../src/', import.meta.url))
  const mention = (needle: string) => sources.filter((file) => readFileSync(file, 'utf8').includes(needle)).map((file) => file.replace(/\\/g, '/').split('/src/')[1])
  check('botRulesForTests и SVARA_BOT_RULES_TEST се срещат само в svaraMatchRuntime.ts', JSON.stringify(mention('botRulesForTests')) === '["games/svara/runtime/svaraMatchRuntime.ts"]' && JSON.stringify(mention('SVARA_BOT_RULES_TEST')) === '["games/svara/runtime/svaraMatchRuntime.ts"]', { a: mention('botRulesForTests'), b: mention('SVARA_BOT_RULES_TEST') })
  const creators = sources.flatMap((file) => readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('createSvaraMatchRuntime(')).map((line) => `${file.replace(/\\/g, '/').split('/src/')[1]}: ${line.trim()}`)).filter((line) => !line.includes('export function'))
  check('единственият production runtime се създава без тестова опция (createSvaraLobby.ts)', creators.length === 1 && creators[0]!.startsWith('games/svara/createSvaraLobby.ts') && !creators[0]!.includes('botRules'), creators)
  check('настройките от админ панела не споменават правилата, стратегията или семето', ['adminSettingsStore.ts'].every((name) => { const text = readFileSync(new URL(`../src/db/${name}`, import.meta.url), 'utf8'); return !/rulesVersion|botStrategy|botSeed|botRules/.test(text) }))
})

await scenario('11. Вътрешните полета са в списъка на забранените ключове; старият протокол не е променен', () => {
  const required = ['botSeed', 'botStrategy', 'botControlled', 'botTurn', 'departures', 'decidedWinner']
  check('шестте еднозначно вътрешни имена са в SVARA_SNAPSHOT_FORBIDDEN_KEYS', required.every((key) => SVARA_SNAPSHOT_FORBIDDEN_KEYS.includes(key)))
  check('старите ключове са запазени на мястото си (само добавяне)', ['hands', 'shownHands', 'points', 'ledger', 'processedCommands', 'fingerprint', 'deck', 'random', 'createDeck', 'pending', 'acted', 'raiseLocked', 'firstActor', 'order', 'voluntary', 'deadMoneyFrom', 'stacks', 'config'].every((key, index) => SVARA_SNAPSHOT_FORBIDDEN_KEYS[index] === key))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)
